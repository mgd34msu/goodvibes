import type { Database } from 'bun:sqlite';
import type { ChannelInboundMessage } from './index.ts';
import type { ArrivedMessage } from './answer-coordination.ts';

export type ReceivedMessage = Omit<ArrivedMessage, 'id'> & { readonly id?: string | undefined };

/** `arrived`: it is still to be settled which machine answers it. `taken`: this one does. */
export type WaitingMessage = ({ readonly arrived: ReceivedMessage } | { readonly taken: ChannelInboundMessage }) & {
  /** It came here in a backup and may have been answered since, so it waits for the user's decision. */
  readonly isFromBackup?: true | undefined;
};

interface WaitingRow {
  readonly id: number;
  readonly channelId: string | undefined;
  readonly message: WaitingMessage;
}

/** How a message from a backup is called in the list of those the user decides on. */
const ID_PREFIX = 'wait_';

/** The messages no session has yet. They are kept, so that none is lost when GoodVibes ends before that. */
export class WaitingMessages {
  constructor(private readonly db: Database) {}

  add(channelId: string | undefined, message: WaitingMessage): number {
    const { lastInsertRowid } = this.db.query('INSERT INTO mod_channel_waiting_messages (channel_id, message_json) VALUES (?, ?)')
      .run(channelId ?? null, JSON.stringify(message));
    return Number(lastInsertRowid);
  }

  has(id: number): boolean {
    return this.db.query('SELECT 1 FROM mod_channel_waiting_messages WHERE id = ?').get(id) !== null;
  }

  remove(id: number): void {
    this.db.query('DELETE FROM mod_channel_waiting_messages WHERE id = ?').run(id);
  }

  removeOf(channelId: string): void {
    this.db.query('DELETE FROM mod_channel_waiting_messages WHERE channel_id = ?').run(channelId);
  }

  /** In the order in which they arrived. */
  list(): readonly WaitingRow[] {
    return this.db.query<{ id: number; channel_id: string | null; message_json: string }, []>(
      'SELECT id, channel_id, message_json FROM mod_channel_waiting_messages ORDER BY id',
    ).all().map(({ id, channel_id, message_json }) => ({
      id,
      channelId: channel_id ?? undefined,
      message: JSON.parse(message_json) as WaitingMessage,
    }));
  }

  /** Those that wait for the user's decision, the newest first, of all channels or of one. */
  undecided(channelId?: string): readonly { readonly id: string; readonly record: ChannelInboundMessage }[] {
    return this.list().toReversed().flatMap(({ id, message }) => (message.isFromBackup && 'taken' in message && message.taken.channelId === (channelId ?? message.taken.channelId)
      ? [{ id: `${ID_PREFIX}${id}`, record: message.taken }]
      : []));
  }

  /** Whether an entry in the list of what the user decides on is one of these. */
  hasName(id: string): boolean {
    return id.startsWith(ID_PREFIX);
  }

  /** Its number here once the user has decided on it; none when that was done before. */
  decide(name: string, isAnswered: boolean): number | undefined {
    const id = Number(name.slice(ID_PREFIX.length));
    const { changes } = this.db.query(isAnswered
      ? "UPDATE mod_channel_waiting_messages SET message_json = json_remove(message_json, '$.isFromBackup') WHERE id = ? AND json_extract(message_json, '$.isFromBackup')"
      : "DELETE FROM mod_channel_waiting_messages WHERE id = ? AND json_extract(message_json, '$.isFromBackup')").run(id);
    return changes > 0 ? id : undefined;
  }
}
