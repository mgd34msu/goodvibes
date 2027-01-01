/**
 * Whether a message has arrived on Telegram whose answer got lost, as when GoodVibes was ended by force.
 *
 * Telegram lists nothing for a bot, but numbers its messages (see `telegram-history.ts`). So a message has a higher number
 * than all that was known when it went out, and what stands in the chat from there on is looked at.
 */
import type { Database } from 'bun:sqlite';
import { LONGEST_PAUSE_MS, pause } from './message-delivery.ts';
import { refusalOf } from './channel-errors.ts';
import type { DurableChannelOffsetStore } from './telegram-delegated.ts';
import { AT_ONCE, canReadOnTelegram, deleteOnTelegram, MAX_ASKED, numberRowOf, readOnTelegram, type AskTelegram, type TelegramNumbers } from './telegram-history.ts';

export interface TelegramChat {
  readonly botId: string;
  readonly chatId: string;
}

interface SentMessage {
  /** The highest number that was known before it went out for the first time; 0 when none was. */
  readonly after: number;
  /** The one Telegram gave it; null until that is known. */
  readonly number: number | null;
  /** 1 while messages are compared with it. When that broke off, a copy may be left in the chat (see `readOnTelegram`). */
  readonly isCompared: number;
}

/** So many of those that have arrived are known by their numbers. */
const MAX_ARRIVED = 1_000;

const keyOf = ({ botId, chatId }: TelegramChat): string => `${botId}:${chatId}`;
const rowKeyOf = ({ botId, chatId }: TelegramChat): string => `numbers:${botId}:${numberRowOf(chatId)}`;

/** The messages to Telegram, kept over a restart. */
export class TelegramSends {
  constructor(private readonly db: Database, private readonly offsets: DurableChannelOffsetStore) {}

  /** The highest number that is known of those the messages of this chat are numbered with; 0 when none is. */
  last(chat: TelegramChat): number {
    return this.offsets.getOffset(rowKeyOf(chat));
  }

  saw(chat: TelegramChat, number: number): void {
    if (number > this.last(chat)) this.offsets.saveOffset(rowKeyOf(chat), number);
  }

  /** Before a message goes out. False when an earlier try of it may have arrived. */
  goesOut(id: string, channelId: string, chat: TelegramChat): boolean {
    if (this.of(id, chat)?.number === null) return false;
    this.db.query('INSERT OR REPLACE INTO mod_channel_telegram_sends (message_id, channel_id, chat, after_number) VALUES (?, ?, ?, ?)')
      .run(id, channelId, keyOf(chat), this.last(chat));
    return true;
  }

  /**
   * Another machine tried to send it, with this as the highest number it knew before that. Whether that one was in the
   * middle of comparing messages with it isn't known.
   */
  triedElsewhere(id: string, channelId: string, chat: TelegramChat, after: number): void {
    this.db.query('INSERT OR IGNORE INTO mod_channel_telegram_sends (message_id, channel_id, chat, after_number, is_compared) VALUES (?, ?, ?, ?, 1)')
      .run(id, channelId, keyOf(chat), after);
  }

  of(id: string, chat: TelegramChat): SentMessage | undefined {
    return this.db.query<SentMessage, [string, string]>(
      'SELECT after_number AS after, number, is_compared AS isCompared FROM mod_channel_telegram_sends WHERE message_id = ? AND chat = ?',
    ).get(id, keyOf(chat)) ?? undefined;
  }

  noteCompared(id: string, isCompared: boolean): void {
    this.db.query('UPDATE mod_channel_telegram_sends SET is_compared = ? WHERE message_id = ?').run(isCompared ? 1 : 0, id);
  }

  arrived(id: string, chat: TelegramChat, number: number): void {
    this.db.transaction(() => {
      this.db.query('UPDATE mod_channel_telegram_sends SET number = ?, is_compared = 0 WHERE message_id = ?').run(number, id);
      this.db.query('DELETE FROM mod_channel_telegram_sends WHERE number IS NOT NULL AND id <= (SELECT MAX(id) FROM mod_channel_telegram_sends) - ?').run(MAX_ARRIVED);
      this.saw(chat, number);
    })();
  }

  /** Telegram has refused it. */
  forget(id: string): void {
    this.db.query('DELETE FROM mod_channel_telegram_sends WHERE message_id = ?').run(id);
  }

  deleteByChannel(channelId: string): void {
    this.db.query('DELETE FROM mod_channel_telegram_sends WHERE channel_id = ?').run(channelId);
  }

  /** Whether this installation has sent the message with this number. */
  isOwn(chat: TelegramChat, number: number): boolean {
    return this.db.query<{ found: number }, [string, number]>('SELECT 1 AS found FROM mod_channel_telegram_sends WHERE chat = ? AND number = ?').get(keyOf(chat), number) !== null;
  }
}

/** Telegram makes spaces of some signs and leaves out others that show nothing. */
const shownIn = (text: string): string => text.replace(/[\s\p{C}\p{M}]+/gu, '');

/** The clock here may go otherwise than the one of Telegram. */
const CLOCK_MARGIN_MS = 60_000;

/** Telegram takes only so many requests at a time, and says when it takes the next one. */
const patiently = ({ call, url, signal }: AskTelegram): AskTelegram => ({
  url,
  signal,
  call: async (...request) => {
    for (let paused = 0; ;) {
      const resp = await call(...request);
      if (resp.status !== 429) return resp;
      const { text, waitMs = LONGEST_PAUSE_MS } = await refusalOf('Telegram', resp);
      paused += waitMs;
      if (paused >= LONGEST_PAUSE_MS) throw new Error(text);
      await pause(waitMs, [signal]);
      signal.throwIfAborted();
    }
  },
});

/** An earlier try of a message. */
interface Try {
  readonly since: number;
  /** It has a higher number than this one, which was looked up to. */
  readonly after: number;
  /** Whatever has a higher number came after that time. Otherwise that shows by its age. */
  readonly isNumbered: boolean;
}

/** Sends one text to a chat, in one message or several. */
export class TelegramDelivery {
  /** The message that goes out next was not found, but may stand behind the numbers of other chats. */
  private notFound: Try | undefined;

  constructor(private readonly to: {
    readonly sends: TelegramSends;
    readonly numbers: TelegramNumbers;
    readonly chat: TelegramChat;
    readonly ask: AskTelegram;
    /** Whether a message of the bot is known to be another one, though this installation has not sent it. */
    readonly isAnother: (number: number) => Promise<boolean>;
    /** `from`: when it went out. */
    readonly onArrived: (number: number, from: number) => void;
  }) {}

  /** Undefined when the numbers don't tell. */
  async isThere(text: string, id: string, since: number): Promise<boolean | undefined> {
    const { sends, numbers, chat } = this.to;
    const ask = patiently(this.to.ask);
    this.notFound = undefined;
    // Should another machine have sent it without this one having heard how, no number is known.
    const { after, number, isCompared } = sends.of(id, chat) ?? { after: 0, number: null, isCompared: 0 };
    if (number !== null) return true;
    if (after === 0) return this.notThereYet({ since, after, isNumbered: false }, ask);
    const last = Math.max(after, sends.last(chat), numbers.last() ?? 0);
    const byBot: number[] = [];
    let end = after + 1;
    for (let isAny = true; isAny || end <= last; end += AT_ONCE) {
      if (end > after + MAX_ASKED) return undefined;
      const standing = await this.standing(end, end + AT_ONCE, last, ask);
      isAny = standing.isAny;
      byBot.push(...standing.byBot);
    }
    const { same, isUnclear } = await this.compare(text, id, byBot, { since, after, isNumbered: true }, isCompared === 1, ask);
    const [there, ...copies] = same.toReversed();
    for (const copy of copies) await deleteOnTelegram(chat.chatId, copy, ask);
    if (there !== undefined) {
      this.note(id, there, since);
      return true;
    }
    return isUnclear ? undefined : this.notThereYet({ since, after: end - 1, isNumbered: true }, ask);
  }

  /**
   * It can go out again. Where that is no proof, because the numbers of other chats lie between or none is known, it is
   * looked for once more after that, and for that the bot has to be able to read there.
   */
  private async notThereYet(earlier: Try, ask: AskTelegram): Promise<false | undefined> {
    const { chatId } = this.to.chat;
    const isProof = earlier.isNumbered && numberRowOf(chatId) !== '';
    if (!isProof && !await canReadOnTelegram(chatId, ask)) return undefined;
    this.notFound = earlier;
    return false;
  }

  /**
   * Telegram has taken the message that went out at `from` under this number. When an earlier try of it stands behind
   * the numbers of other chats, this one is taken away again.
   */
  async arrived(text: string, id: string, number: number, from: number, stop: AbortSignal | undefined): Promise<void> {
    const { chat, ask: { signal, ...how } } = this.to;
    const { notFound } = this;
    this.notFound = undefined;
    this.note(id, number, from);
    if (!notFound) return;
    const ask = patiently({ ...how, signal: stop ? AbortSignal.any([signal, stop]) : signal });
    const first = Math.max(notFound.after + 1, number - MAX_ASKED);
    for (let end = number; end > first; end -= AT_ONCE) {
      const { byBot } = await this.standing(Math.max(first, end - AT_ONCE), end, number, ask);
      const { same: [there], isOver } = await this.compare(text, id, byBot, notFound, false, ask);
      if (there !== undefined) {
        this.note(id, there, notFound.since);
        return deleteOnTelegram(chat.chatId, number, ask);
      }
      if (isOver) return;
    }
  }

  private note(id: string, number: number, from: number): void {
    this.to.sends.arrived(id, this.to.chat, number);
    this.to.onArrived(number, from);
  }

  /** What stands in the chat with a number from `from` to before `end`. */
  private async standing(from: number, end: number, last: number, ask: AskTelegram): Promise<{ readonly isAny: boolean; readonly byBot: readonly number[] }> {
    const { sends, numbers, chat, isAnother } = this.to;
    const found = await Promise.all(Array.from({ length: end - from }, async (_, i) => {
      const number = from + i;
      if (sends.isOwn(chat, number)) return { number, isOpen: false };
      const there = await numbers.lookAt(number, chat.chatId, last, ask);
      return there && { number, isOpen: there.isByBot && !await isAnother(number) };
    }));
    const there = found.filter((each) => each !== undefined);
    return { isAny: there.length > 0, byBot: there.filter(({ isOpen }) => isOpen).map(({ number }) => number) };
  }

  /** Which of these messages of the bot say this, the newest first; only that one without `isEach`. */
  private async compare(text: string, id: string, byBot: readonly number[], { since, isNumbered }: Try, isEach: boolean, ask: AskTelegram): Promise<{
    readonly same: readonly number[];
    /** The bot is not told what one of them says. */
    readonly isUnclear: boolean;
    /** Those before are older. */
    readonly isOver: boolean;
  }> {
    const { sends, chat } = this.to;
    const same: number[] = [];
    let isUnclear = false;
    for (const number of byBot.toReversed()) {
      sends.noteCompared(id, true);
      const message = await readOnTelegram(chat.chatId, number, ask, (copy) => sends.saw(chat, copy));
      sends.noteCompared(id, false);
      const isOlder = message !== undefined && message.ageMs > Date.now() - since + CLOCK_MARGIN_MS;
      if (!message) isUnclear = true;
      else if (shownIn(message.said.content) === shownIn(text) && (isNumbered || !isOlder)) same.push(number);
      else if (isOlder) return { same, isUnclear, isOver: true };
      if (same.length > 0 && !isEach) break;
    }
    return { same, isUnclear, isOver: false };
  }
}
