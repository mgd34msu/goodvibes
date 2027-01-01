/** Messages that were taken out of their chat with `/undo`, with what was attached to them. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AttachmentRecord, MessageRecord } from '@goodvibes/contracts';
import { asOneMessage } from '@goodvibes/contracts/message-files';

export interface TakenBackMessage {
  readonly content: string;
  readonly attachments: readonly AttachmentRecord[];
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
export const wholeTurn = async (client: Pick<GoodVibesClient, 'wholeMessage'>, messages: readonly MessageRecord[]): Promise<TakenBackMessage> =>
  asOneMessage(await Promise.all(messages.map((message) => client.wholeMessage(message))));
