/** Messages that were taken out of their chat with `/undo` or to be answered anew, with what was attached to them. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AttachmentRecord, MessageRecord } from '@goodvibes/contracts';
import type { MessageHooks } from './send-message.ts';

export interface TakenBackMessage {
  readonly content: string;
  readonly attachments: readonly AttachmentRecord[];
}

/** A message that is kept until it is in its chat again. */
export interface HeldMessage {
  /** To be sent with. When it can't be, it is where messages are written. */
  readonly hooks: MessageHooks;
  /** It still is in the chat. */
  readonly letGo: () => void;
}

/** For `/redo`: the last one of each chat comes first. */
export class TakenBackMessages {
  private readonly bySession = new Map<string, readonly TakenBackMessage[]>();

  add(sessionId: string, message: TakenBackMessage): void {
    this.bySession.set(sessionId, [...(this.bySession.get(sessionId) ?? []), message]);
  }

  take(sessionId: string): TakenBackMessage | undefined {
    const messages = this.bySession.get(sessionId) ?? [];
    this.bySession.set(sessionId, messages.slice(0, -1));
    return messages.at(-1);
  }
}

/** The messages of one turn as one, with the contents of their files: the service drops those together with the messages. */
export async function asOneMessage(client: Pick<GoodVibesClient, 'wholeMessage'>, messages: readonly MessageRecord[]): Promise<TakenBackMessage> {
  const whole = await Promise.all(messages.map((message) => client.wholeMessage(message)));
  return {
    content: whole.map(({ content }) => content).join('\n\n'),
    // Pictures of two messages can have the same id.
    attachments: whole.flatMap(({ attachments = [] }) => attachments.map((file) => ({ ...file, id: crypto.randomUUID() }))),
  };
}
