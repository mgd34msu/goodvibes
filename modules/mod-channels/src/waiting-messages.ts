import type { Database } from 'bun:sqlite';
import type { ChannelInboundMessage } from './index.ts';
import type { ArrivedMessage } from './sharing.ts';

export type ReceivedMessage = Omit<ArrivedMessage, 'id'> & { readonly id?: string | undefined };

/** `arrived`: it is still to be settled which machine answers it. `taken`: this one does. */
export type WaitingMessage = { readonly arrived: ReceivedMessage } | { readonly taken: ChannelInboundMessage };

/** The messages no session has yet. They are kept, so that none is lost when GoodVibes ends before that. */
export class WaitingMessages {
  constructor(private readonly db: Database) {}

  add(channelId: string | undefined, message: WaitingMessage): number {
    const { lastInsertRowid } = this.db.query('INSERT INTO mod_channel_waiting_messages (channel_id, message_json) VALUES (?, ?)')
      .run(channelId ?? null, JSON.stringify(message));
    return Number(lastInsertRowid);
  }

  remove(id: number): void {
    this.db.query('DELETE FROM mod_channel_waiting_messages WHERE id = ?').run(id);
  }

  removeOf(channelId: string): void {
    this.db.query('DELETE FROM mod_channel_waiting_messages WHERE channel_id = ?').run(channelId);
  }

  /** In the order in which they arrived. */
  list(): readonly { readonly id: number; readonly channelId: string | undefined; readonly message: WaitingMessage }[] {
    return this.db.query<{ id: number; channel_id: string | null; message_json: string }, []>(
      'SELECT id, channel_id, message_json FROM mod_channel_waiting_messages ORDER BY id',
    ).all().map(({ id, channel_id, message_json }) => ({
      id,
      channelId: channel_id ?? undefined,
      message: JSON.parse(message_json) as WaitingMessage,
    }));
  }
}
