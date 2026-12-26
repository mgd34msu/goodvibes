/** Messages that were taken out of their chat with `/undo` or to be answered anew, with what was attached to them. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { NAMED_FILE, sentParts, type AttachmentRecord, type MessageRecord } from '@goodvibes/contracts';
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
  const parts = whole.map(({ content }) => sentParts(content));
  // Two of them can name the same file.
  const named = new Map(parts.flatMap(({ files }) => files.map(({ name, block }) => [name, block] as const)));
  const attachments = new Map(whole.flatMap(({ attachments: files = [] }) => files.map((file) => {
    if (file.id.startsWith(NAMED_FILE)) return [`${NAMED_FILE}${file.name}`, file] as const;
    // Pictures of two messages can have the same id.
    const id = crypto.randomUUID();
    return [id, { ...file, id }] as const;
  })));
  return {
    content: [...parts.flatMap(({ outputs }) => outputs.map(({ block }) => block)), ...parts.map(({ text }) => text), ...named.values()].join('\n\n'),
    attachments: [...attachments.values()],
  };
}
