/** Messages that came before anything was set up that could answer them: each goes out as soon as something can. */
import { failedAtTheEnd } from '@goodvibes/client-runtime/turn-failure';
import { isWrittenByUser, newestAsked, NO_MODEL_YET, type SessionEvent, type SessionRecord } from '@goodvibes/contracts';
import type { DaemonContext } from './daemon-context.ts';
import { sessionOrDefaultModel } from './turn-driver.ts';

type Host = Pick<DaemonContext, 'sink' | 'nativeDriver'> & { readonly isUnattended: (sessionId: string) => boolean };

/** Whether anything would answer in a chat: a program, a model chosen for it, or one that GoodVibes finds by itself. */
export async function canAnswer({ sink, nativeDriver }: Pick<Host, 'sink' | 'nativeDriver'>, chat: Pick<SessionRecord, 'driverId' | 'model'>): Promise<boolean> {
  return chat.driverId !== 'native' || !nativeDriver || sessionOrDefaultModel(sink, chat) !== undefined
    || await nativeDriver.automaticModel() !== undefined;
}

export class PendingModelMessages {
  /** The chats that end with such a message. */
  private readonly chats = new Set<string>();
  private looking: Promise<void> | undefined;
  private looksAgain = false;

  constructor(private readonly host: Host, private readonly sendAgain: (sessionId: string, messageId: string) => Promise<unknown>) {}

  hear(event: SessionEvent): void {
    if (event.type === 'turn.failed') {
      if (event.error === NO_MODEL_YET) this.note(event.sessionId);
    } else if (event.type === 'turn.started' || event.type === 'session.deleted') {
      this.chats.delete(event.sessionId);
    } else if (event.type === 'settings.updated' || (event.type === 'session.updated' && this.chats.has(event.session.id))) {
      this.look();
    }
  }

  /** Keeps the message a chat ends with, if that is why it failed. An app that shows the chat asks for it too, so a restart loses none. */
  note(sessionId: string): void {
    if (this.chats.has(sessionId) || this.host.isUnattended(sessionId)) return;
    const messages = this.host.sink.listMessages(sessionId);
    const asked = newestAsked(messages);
    if (asked && isWrittenByUser(asked) && failedAtTheEnd(messages)?.content.includes(NO_MODEL_YET)) this.chats.add(sessionId);
  }

  /** To be called when there may be a model now. */
  look(): void {
    if (this.chats.size === 0) return;
    if (this.looking) {
      this.looksAgain = true;
      return;
    }
    this.looking = this.sendWhatCanBe().catch(() => undefined).finally(() => {
      this.looking = undefined;
      if (!this.looksAgain) return;
      this.looksAgain = false;
      this.look();
    });
  }

  private async sendWhatCanBe(): Promise<void> {
    for (const id of [...this.chats]) {
      const session = this.host.sink.getSession(id);
      if (!session || session.status === 'closed') this.chats.delete(id);
      if (!session || session.status !== 'idle' || !await canAnswer(this.host, session) || !this.chats.delete(id)) continue;
      const asked = newestAsked(this.host.sink.listMessages(id));
      if (asked) await this.sendAgain(id, asked.id).catch((err: unknown) => console.warn('[goodvibes] A message that had waited for a model was not sent:', err));
    }
  }
}
