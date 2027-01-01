/** What was said in a chat last, read from the chat service, for when the machine that answered there can't be asked. */
import { z } from 'zod';
import { isSignature, type ServiceCall } from './answer-claims.ts';
import { discordSaid, inWords, ntfySaid, slackSaid } from './incoming-files.ts';
import { discordIdAt, isLater, slackMessageId } from './missed-messages.ts';
import { jsonFrom } from './channel-errors.ts';
import { signs } from './slack-text.ts';
import { NTFY_SELF_TAG } from './whatsapp-ntfy.ts';

export interface SaidInChat {
  /** The id its listener gives a message, or the one of the service for what GoodVibes said. */
  readonly id: string;
  readonly isReply: boolean;
  readonly text: string;
  readonly at: number;
}

/** As many as Slack and Discord give out at once. */
const MESSAGES = 100;

const SlackMeSchema = z.object({ ok: z.literal(true), bot_id: z.string().optional() });
const SlackSaidSchema = z.object({
  messages: z.array(z.object({
    ts: z.string(),
    text: z.string().default(''),
    user: z.string().optional(),
    bot_id: z.string().optional(),
    client_msg_id: z.string().optional(),
    files: z.unknown(),
    attachments: z.unknown(),
  })),
  has_more: z.boolean().optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const DiscordMeSchema = z.object({ id: z.string() });
const DiscordSaidSchema = z.array(z.object({ id: z.string(), content: z.string(), timestamp: z.string(), author: z.object({ id: z.string() }) }).passthrough());
const NtfySaidSchema = z.object({
  id: z.string(),
  time: z.number(),
  event: z.literal('message'),
  topic: z.string(),
  message: z.string(),
  attachment: z.unknown(),
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

/** Two of the same millisecond still have an order at the service. */
const byPosition = (a: string, b: string): number => Number(isLater(a, b)) - Number(isLater(b, a));

/**
 * Throws when the app may not read the channel. The user's own messages are those of the accounts `isUser` is true for.
 * With `since`, all that was said since then, and not only the last ones.
 */
export async function saidInSlack(call: ServiceCall, token: string, channel: string, isUser: (account: string) => boolean, since?: number): Promise<readonly SaidInChat[]> {
  const ask = async (method: string): Promise<unknown> =>
    jsonFrom('Slack', await call('GET', `https://slack.com/api/${method}`, { headers: { authorization: `Bearer ${token}` } }));
  const { bot_id: own } = SlackMeSchema.parse(await ask('auth.test'));
  const oldest = since === undefined ? '' : `&oldest=${(since / 1_000).toFixed(6)}`;
  const messages: z.infer<typeof SlackSaidSchema>['messages'] = [];
  for (let cursor = ''; ;) {
    const page = SlackSaidSchema.parse(await ask(
      `conversations.history?channel=${encodeURIComponent(channel)}&limit=${MESSAGES}${oldest}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`,
    ));
    messages.push(...page.messages);
    cursor = since !== undefined && page.has_more ? page.response_metadata?.next_cursor ?? '' : '';
    if (!cursor) break;
  }
  return messages.sort((a, b) => byPosition(a.ts, b.ts)).flatMap(({ ts, user, bot_id, client_msg_id, ...said }) => {
    const isReply = bot_id !== undefined && bot_id === own;
    if (!isReply && (bot_id !== undefined || user === undefined || !isUser(user))) return [];
    const id = isReply ? ts : slackMessageId(channel, { clientMsgId: client_msg_id, ts });
    return id === undefined ? [] : [{ id, isReply, text: isReply ? said.text : inWords(slackSaid(said)), at: Math.round(Number(ts) * 1_000) }];
  });
}

export async function saidInDiscord(call: ServiceCall, token: string, channelId: string, isUser: (account: string) => boolean, since?: number): Promise<readonly SaidInChat[]> {
  const headers = { authorization: `Bot ${token}` };
  const me = DiscordMeSchema.parse(await jsonFrom('Discord', await call('GET', 'https://discord.com/api/v10/users/@me', { headers })));
  const messages: z.infer<typeof DiscordSaidSchema> = [];
  for (let after = since === undefined ? undefined : discordIdAt(since); ;) {
    const page = DiscordSaidSchema.parse(await jsonFrom('Discord', await call(
      'GET', `https://discord.com/api/v10/channels/${channelId}/messages?limit=${MESSAGES}${after === undefined ? '' : `&after=${after}`}`, { headers },
    )));
    messages.push(...page);
    if (after === undefined || page.length < MESSAGES) break;
    after = page.map(({ id }) => BigInt(id)).reduce((a, b) => (a > b ? a : b));
  }
  return messages.sort((a, b) => byPosition(a.id, b.id)).flatMap((message) => {
    const { id, content, timestamp, author } = message;
    const isReply = author.id === me.id;
    return isReply || isUser(author.id)
      ? [{ id: isReply ? id : `discord_${id}`, isReply, text: isReply ? content : inWords(discordSaid(message)), at: Date.parse(timestamp) }]
      : [];
  });
}

/** ntfy keeps its messages for some hours. */
export async function saidOnNtfy(call: ServiceCall, token: string | undefined, topicUrl: string, isUser: (sender: string) => boolean): Promise<readonly SaidInChat[]> {
  const listed = await call('GET', `${topicUrl.replace(/\/$/, '')}/json?poll=1&since=all`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!listed.ok) throw new Error(`ntfy answered ${listed.status}`);
  return (await listed.text()).split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    const { data } = NtfySaidSchema.safeParse(JSON.parse(line));
    if (!data) return [];
    const isReply = data.tags?.includes(NTFY_SELF_TAG) === true;
    if (!isReply && !isUser(data.title ?? data.topic)) return [];
    return [{ id: isReply ? data.id : `ntfy_${data.id}`, isReply, text: isReply ? data.message : inWords(ntfySaid(data)), at: data.time * 1_000 }];
  });
}

/** In place of a key, a name or the home folder; a private letter that no text has. */
const BLOTTED = '\uE000';

/** The letters and digits of a text, without what Slack writes in its own way: the address behind words, and emoji. */
const plain = (text: string): string => text
  .replace(/<[^<>|]+\|([^<>]*)>/g, '$1')
  .replace(/(?:https?:\/\/|mailto:|tel:)|:[a-z0-9_+-]+:|[0-9#*]\uFE0F?\u20E3/gi, '')
  .replace(/[^\p{L}\p{N}\uE000]+/gu, '');

/**
 * Whether what a service has, as it gives it out, is this reply as a version up to 4.4.0 sent it: at most 3,800
 * characters of it, and up to 4.3.0 with keys, names and folders blotted out. That one sent Slack the signs & < > as they
 * were, so Slack may have read a link, a person or a channel in it.
 */
export function isSameText(there: string, here: string): boolean {
  // The ntfy server makes a file of one that is too long for it.
  if (there === 'You received a file: attachment.txt') return Buffer.byteLength(here) > 4_096;
  // Slack may have made two messages of one that became longer with its own signs.
  const isCut = there.length >= 3_800;
  const whole = plain(signs(here));
  const parts = plain(signs((isCut ? there.replace(/(?:\[[A-Z_]*)?(?:\.\.\.)?$/, '') : there)
    .replace(/\[REDACTED(?:_[A-Z_]+)?\]|<[@#!][^<>]*>/g, BLOTTED))).split(BLOTTED);
  let at = 0;
  for (const [i, part] of parts.entries()) {
    const isLast = i === parts.length - 1 && !isCut;
    const found = isLast ? whole.length - part.length : i === 0 ? 0 : whole.indexOf(part, at);
    if (found < at || !whole.startsWith(part, found) || (isLast && i === 0 && found !== 0)) return false;
    at = found + part.length;
  }
  return true;
}

/** The user's messages and the replies, the oldest first, without what the machines wrote for each other. */
export function inOrder(said: readonly SaidInChat[]): readonly SaidInChat[] {
  return said.filter(({ text, isReply }) => text.trim() && !(isReply && isSignature(text))).sort((a, b) => a.at - b.at);
}
