/**
 * What stands in a chat with a Telegram bot, from some message on.
 *
 * Telegram lists nothing for a bot. But the messages of a bot are numbered one after the other, over all of its private
 * chats, and a request to end the sharing of a place in one of them is refused with the reason: there is no such message
 * in the chat, it isn't one of the bot, or it shares no place. So nothing changes, and it shows what the bot has written.
 */
import { z } from 'zod';
import type { ServiceCall } from './answer-claims.ts';
import { telegramSaid, type Said } from './incoming-files.ts';
import { AGAIN_AFTER_MS, pause } from './message-delivery.ts';
import { jsonFrom, refusalOf } from './channel-errors.ts';

const AnswerSchema = z.object({ ok: z.boolean(), description: z.string().optional() });
const NO_PLACE = /no live location/i;
const NOT_ITS_OWN = /can't be edited/i;
const NOT_THERE = /not found/i;
export const AT_ONCE = 5;
export const MAX_ASKED = 200;
const MAX_KNOWN = 500;
/** So many are looked at before a message when nothing older is known. */
const LOOKED_BACK = 20;
/** So many are kept over a restart. */
const MAX_KEPT = 50;
const MAX_MISSED = 20;

export const telegramMessageId = (number: number): string => `telegram_${number}`;

/** A bot has one row of numbers for all its private chats and small groups: ''. Each supergroup and channel has its own. */
export const numberRowOf = (chatId: string): string => (/^-?\d+$/.test(chatId) && !chatId.startsWith('-100') ? '' : chatId);

const CopySchema = z.object({
  result: z.object({ message_id: z.number(), forward_origin: z.object({ date: z.number() }).optional().catch(undefined) }).passthrough(),
});

/**
 * What a message says that is only known by its number, and how long ago it was written; undefined when it is gone or
 * can't be forwarded. Telegram gives a message out once, but a bot that forwards one is told what it says. So it is
 * forwarded to its own chat without a sound, and that copy is deleted at once.
 */
export async function readOnTelegram(
  chatId: string,
  number: number,
  ask: AskTelegram,
  noteCopy: (number: number) => void,
): Promise<{ readonly said: Said; readonly ageMs: number } | undefined> {
  const resp = await post(ask, 'forwardMessage', { chat_id: chatId, from_chat_id: chatId, message_id: number, disable_notification: true });
  // It is tried again later.
  if (isForNow(resp)) throw new Error((await refusalOf('Telegram', resp)).text);
  const copy = CopySchema.safeParse(await jsonFrom('Telegram', resp)).data?.result;
  if (!copy) return undefined;
  noteCopy(copy.message_id);
  await deleteOnTelegram(chatId, copy.message_id, ask);
  const now = Date.parse(resp.headers.get('date') ?? '') || Date.now();
  return { said: telegramSaid(copy), ageMs: copy.forward_origin ? now - copy.forward_origin.date * 1_000 : 0 };
}

const ChatSchema = z.object({ ok: z.literal(true), result: z.object({ has_protected_content: z.boolean().optional() }) });

/** Whether `readOnTelegram` works in a chat. Its owner can forbid that messages are forwarded. */
export async function canReadOnTelegram(chatId: string, ask: AskTelegram): Promise<boolean> {
  const resp = await post(ask, 'getChat', { chat_id: chatId });
  if (isForNow(resp)) throw new Error((await refusalOf('Telegram', resp)).text);
  const chat = ChatSchema.safeParse(await jsonFrom('Telegram', resp)).data;
  return chat !== undefined && chat.result.has_protected_content !== true;
}

/** What a message says that another machine has fetched; undefined when there is nothing in it. */
export async function saidOnTelegram(...message: Parameters<typeof readOnTelegram>): Promise<Said | undefined> {
  const { said } = await readOnTelegram(...message) ?? {};
  return said?.content || said?.files ? said : undefined;
}

const post = ({ call, url, signal }: AskTelegram, method: string, body: object): Promise<Response> =>
  call('POST', `${url}/${method}`, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });

/** Telegram may do it a moment later. */
const isForNow = ({ status }: Response): boolean => status === 429 || status >= 500;

/** Takes a message of the bot out of a chat. */
export async function deleteOnTelegram(chatId: string, number: number, ask: AskTelegram): Promise<void> {
  for (const wait of [...AGAIN_AFTER_MS, undefined]) {
    const resp = await post(ask, 'deleteMessage', { chat_id: chatId, message_id: number }).catch(() => undefined);
    await resp?.body?.cancel().catch(() => {});
    if (wait === undefined || (resp && !isForNow(resp))) return;
    await pause(wait, [ask.signal]);
    if (ask.signal.aborted) return;
  }
}

const KnownMessageSchema = z.object({
  chatId: z.string(),
  /** The id it is taken with here. */
  id: z.string(),
  from: z.number(),
  to: z.number(),
  /** When a machine with an earlier version has fetched it. */
  fetched: z.object({ from: z.number(), to: z.number(), since: z.number() }).optional(),
});
type KnownMessage = z.infer<typeof KnownMessageSchema>;

/** `until`: what has a higher number came after that. */
export const KnownNumbersSchema = z.object({ messages: z.array(z.tuple([z.number(), KnownMessageSchema])), until: z.number() });
type KnownNumbers = z.infer<typeof KnownNumbersSchema>;

export interface AskTelegram {
  readonly call: ServiceCall;
  /** Where the bot is asked. */
  readonly url: string;
  readonly signal: AbortSignal;
}

/** Everything that came until `at` has come here, and has a number up to this one. */
export interface HeardUpTo {
  readonly number: number;
  readonly at: number;
}

export interface SaidOnTelegram {
  readonly number: number;
  /** The id it is taken with here, when it came here. */
  readonly id?: string | undefined;
  readonly isByBot: boolean;
  /** It came between these times. */
  readonly from: number;
  readonly to: number;
  readonly fetched?: KnownMessage['fetched'];
}

export class TelegramNumbers {
  /** The messages of the users that have come here, by their numbers. */
  private readonly known = new Map<number, KnownMessage>();
  /** Those this machine has sent. */
  private readonly own = new Map<number, Omit<KnownMessage, 'id'>>();
  /** What is behind the other numbers of a chat: `null` when nothing is and nothing will be. */
  private readonly looked = new Map<string, { readonly isByBot: boolean } | null>();
  /** From before a restart. */
  private seen: HeardUpTo | undefined;

  /** False when it was known. */
  came(number: number, message: KnownMessage): boolean {
    if (this.known.has(number)) return false;
    this.known.set(number, message);
    if (this.known.size > MAX_KNOWN) this.known.delete(this.known.keys().next().value!);
    return true;
  }

  /** False when that was known, or the message is not. */
  wasFetched(number: number, fetched: NonNullable<KnownMessage['fetched']>): boolean {
    const message = this.known.get(number);
    if (!message || (message.fetched?.from === fetched.from && message.fetched.to === fetched.to)) return false;
    this.known.set(number, { ...message, fetched });
    return true;
  }

  sent(number: number, message: Omit<KnownMessage, 'id'>): void {
    this.own.set(number, message);
    if (this.own.size > MAX_KNOWN) this.own.delete(this.own.keys().next().value!);
  }

  toKeep(until: number): KnownNumbers {
    return { messages: [...this.known].sort(([a], [b]) => a - b).slice(-MAX_KEPT), until };
  }

  restore({ messages, until }: KnownNumbers): void {
    if (this.known.size > 0) return;
    for (const [number, message] of messages) this.came(number, message);
    const last = messages.at(-1);
    if (last) this.seen = { number: last[0], at: until };
  }

  /** The highest number that is known. */
  last(): number | undefined {
    return this.known.size + this.own.size > 0 ? Math.max(...this.known.keys(), ...this.own.keys()) : undefined;
  }

  idOf(number: number): string | undefined {
    return this.known.get(number)?.id;
  }

  /** What a user has written in a chat since then that is not known here. Nothing when that is a whole conversation with another machine. */
  async unknownSince({ number: heard }: HeardUpTo, chatId: string, ask: AskTelegram): Promise<readonly number[]> {
    const last = Math.max(heard, this.last() ?? 0);
    const unknown: number[] = [];
    for (let next = heard + 1; next <= heard + MAX_ASKED; next += AT_ONCE) {
      const some = (await Promise.all(Array.from({ length: AT_ONCE }, (_, i) => this.lookAt(next + i, chatId, last, ask)))).filter((each) => each !== undefined);
      unknown.push(...some.filter(({ number, isByBot }) => !isByBot && !this.known.has(number)).map(({ number }) => number));
      if (unknown.length > MAX_MISSED) return [];
      if (next + AT_ONCE > last && some.length === 0) break;
    }
    return unknown;
  }

  /** Notes one that Telegram doesn't give out any more since `until`, and says when it came; undefined when it has come here meanwhile. */
  missed(number: number, chatId: string, { at }: HeardUpTo, until: number): { readonly from: number; readonly to: number } | undefined {
    if (this.known.has(number)) return undefined;
    const { from, to: latest } = this.timeOf(number);
    const to = Math.max(from, Math.min(latest, until));
    const came = { from: Math.min(to, Math.max(from, at)), to };
    this.came(number, { chatId, id: telegramMessageId(number), ...came });
    return came;
  }

  /** The messages of a chat around the one with this number, from those that came since `since` on. */
  async around(number: number, since: number, chatId: string, ask: AskTelegram): Promise<readonly SaidOnTelegram[]> {
    const older = Math.max(-Infinity, ...[...this.known].filter(([n, m]) => n < number && m.to < since).map(([n]) => n));
    const first = Math.max(Number.isFinite(older) ? older + 1 : Math.min(number - LOOKED_BACK, ...this.known.keys()), number - MAX_ASKED / 2, 1);
    const last = Math.max(number, ...this.known.keys(), ...this.own.keys());
    const found: { readonly number: number; readonly isByBot: boolean }[] = [];
    for (let next = first; next < first + MAX_ASKED; next += AT_ONCE) {
      const some = (await Promise.all(Array.from({ length: AT_ONCE }, (_, i) => this.lookAt(next + i, chatId, last, ask)))).filter((each) => each !== undefined);
      found.push(...some);
      if (next + AT_ONCE > last && some.length === 0) break;
    }
    return found.map((each) => {
      const known = this.known.get(each.number);
      return known ? { ...each, id: known.id, from: known.from, to: known.to, fetched: known.fetched } : { ...each, ...this.timeOf(each.number) };
    });
  }

  /** Whether a message with this number stands in the chat. Nothing comes any more with one below `last`. */
  async lookAt(number: number, chatId: string, last: number, ask: AskTelegram): Promise<{ number: number; isByBot: boolean } | undefined> {
    const known = this.known.get(number);
    if (known) return known.chatId === chatId ? { number, isByBot: false } : undefined;
    const own = this.own.get(number);
    if (own) return own.chatId === chatId ? { number, isByBot: true } : undefined;
    const key = `${chatId}:${number}`;
    const before = this.looked.get(key);
    if (before !== undefined) return before ? { number, ...before } : undefined;
    const resp = await post(ask, 'stopMessageLiveLocation', { chat_id: chatId, message_id: number });
    const { ok, description = '' } = AnswerSchema.parse(await jsonFrom('Telegram', resp));
    const isByBot = ok || NO_PLACE.test(description);
    if (!isByBot && !NOT_ITS_OWN.test(description)) {
      if (!NOT_THERE.test(description)) throw new Error(description);
      if (number < last) this.note(key, null);
      return undefined;
    }
    this.note(key, { isByBot });
    return { number, isByBot };
  }

  private note(key: string, what: { readonly isByBot: boolean } | null): void {
    this.looked.set(key, what);
    if (this.looked.size > MAX_KNOWN) this.looked.delete(this.looked.keys().next().value!);
  }

  /** The numbers rise with the time, so a message came between those next to it that are known. */
  private timeOf(number: number): { readonly from: number; readonly to: number } {
    const { seen } = this;
    const known = [...this.known, ...this.own];
    const from = Math.max(0, ...known.filter(([n]) => n < number).map(([, m]) => m.from), seen && number > seen.number ? seen.at : 0);
    return { from, to: Math.max(from, Math.min(Date.now(), ...known.filter(([n]) => n > number).map(([, m]) => m.to))) };
  }
}
