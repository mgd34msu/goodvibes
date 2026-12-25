import type { AttachmentRecord } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';

export interface UndeliveredMessage {
  readonly id: string;
  readonly text: string;
  readonly attachments: readonly AttachmentRecord[];
}

/**
 * The messages of each session whose turn was stopped or failed before an outside program had them, in
 * memory only. The next prompt that reaches a program takes them along.
 */
export class UndeliveredMessages {
  private readonly bySession = new Map<string, Map<string, UndeliveredMessage>>();

  constructor(sink: EventSink) {
    sink.subscribe(({ event }) => {
      if (event.type === 'session.deleted') this.clear(event.sessionId);
    });
  }

  add(sessionId: string, message: UndeliveredMessage): void {
    const messages = this.bySession.get(sessionId) ?? new Map<string, UndeliveredMessage>();
    this.bySession.set(sessionId, messages.set(message.id, message));
  }

  has(sessionId: string, messageId: string): boolean {
    return this.bySession.get(sessionId)?.has(messageId) === true;
  }

  list(sessionId: string): UndeliveredMessage[] {
    return [...(this.bySession.get(sessionId)?.values() ?? [])];
  }

  delivered(sessionId: string, messages: readonly UndeliveredMessage[]): void {
    const open = this.bySession.get(sessionId);
    if (!open) return;
    for (const message of messages) open.delete(message.id);
    if (open.size === 0) this.bySession.delete(sessionId);
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}
