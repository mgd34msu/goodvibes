/** How far each channel has been heard, kept over a restart, so that what is written meanwhile is fetched and nothing twice. */
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { KnownNumbersSchema } from './telegram-history.ts';

const PositionSchema = z.string().regex(/^\d+(?:\.\d+)?$/);
const LeftOutSchema = z.object({ from: z.number(), to: z.number(), count: z.number() });
const HeardSchema = z.object({
  /** For Slack and Discord: where the last message stands. */
  position: PositionSchema.optional(),
  /** Slack brings more than what mentions its app. */
  hearsAll: z.boolean().optional(),
  repliesMissing: z.object({ from: PositionSchema, lookAt: z.number() }).optional(),
  /** Up to where another run of GoodVibes has seen the channel. */
  seenUpTo: PositionSchema.optional(),
  listenedUntil: z.number().optional(),
  /** For ntfy: the second in which the last message was written, by its clock, and the messages of that second. */
  time: z.number().optional(),
  ids: z.array(z.string()).optional(),
  /** For a Telegram bot whose chats several machines have: the last messages that came. */
  numbers: KnownNumbersSchema.optional(),
  /** What was left out because another run of GoodVibes has seen it, until the user is told in a session. */
  leftOut: LeftOutSchema.optional(),
});
type Heard = z.infer<typeof HeardSchema>;

const dayAndTime = (at: number): string => new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

export class HeardChannels {
  constructor(private readonly db: Database) {}

  of(channelId: string): Heard {
    const row = this.db.query<{ heard_json: string | null }, [string]>('SELECT heard_json FROM mod_channel_profiles WHERE id = ?').get(channelId);
    if (!row?.heard_json) return {};
    try {
      return HeardSchema.parse(JSON.parse(row.heard_json));
    } catch {
      return {};
    }
  }

  keep(channelId: string, change: Heard): void {
    this.write(channelId, { ...this.of(channelId), ...change });
  }

  /** What is written before the channel is listened to again is not for GoodVibes. */
  forget(channelId: string): void {
    const { leftOut } = this.of(channelId);
    this.write(channelId, leftOut && { leftOut });
  }

  /** Counts a message that was written at this time among those that were left out. */
  leaveOut(channelId: string, writtenAt: number): void {
    const { from, to, count } = this.of(channelId).leftOut ?? { from: writtenAt, to: writtenAt, count: 0 };
    this.keep(channelId, { leftOut: { from: Math.min(from, writtenAt), to: Math.max(to, writtenAt), count: count + 1 } });
  }

  /** What the user is to be told about what was left out, if anything. */
  leftOutText(channelId: string): string | undefined {
    const { leftOut } = this.of(channelId);
    if (!leftOut) return undefined;
    const { from, to, count } = leftOut;
    const [first, last] = [dayAndTime(from), dayAndTime(to)];
    const what = count === 1 ? `A message you wrote on ${first} was` : `${count} messages you wrote ${first === last ? `on ${first}` : `from ${first} to ${last}`} were`;
    return `${what} left out: GoodVibes has written there since then, but this installation knows nothing of that, as after a backup was restored. If something in ${count === 1 ? 'it' : 'them'} is still to be done, write it again.`;
  }

  private write(channelId: string, heard: Heard | undefined): void {
    this.db.query('UPDATE mod_channel_profiles SET heard_json = ? WHERE id = ?').run(heard ? JSON.stringify(heard) : null, channelId);
  }
}
