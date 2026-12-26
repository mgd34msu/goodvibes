/** What was said in a chat last, read from the chat service, for when the machine that answered there can't be asked. */
import { z } from 'zod';
import { isSignature, type ServiceCall } from './answer-marks.ts';
import { slackMessageId } from './missed-messages.ts';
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
  })),
});
const DiscordMeSchema = z.object({ id: z.string() });
const DiscordSaidSchema = z.array(z.object({ id: z.string(), content: z.string(), timestamp: z.string(), author: z.object({ id: z.string() }) }));
const NtfySaidSchema = z.object({
  id: z.string(),
  time: z.number(),
  event: z.literal('message'),
  topic: z.string(),
  message: z.string(),
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

/** Throws when the app may not read the channel. The user's own messages are those of `account`. */
export async function saidInSlack(call: ServiceCall, token: string, channel: string, account: string): Promise<readonly SaidInChat[]> {
  const ask = async (method: string): Promise<unknown> =>
    (await call('GET', `https://slack.com/api/${method}`, { headers: { authorization: `Bearer ${token}` } })).json();
  const { bot_id: own } = SlackMeSchema.parse(await ask('auth.test'));
  const { messages } = SlackSaidSchema.parse(await ask(`conversations.history?channel=${encodeURIComponent(channel)}&limit=${MESSAGES}`));
  return messages.flatMap(({ ts, text, user, bot_id, client_msg_id }) => {
    const isReply = bot_id !== undefined && bot_id === own;
    if (!isReply && (bot_id !== undefined || user !== account)) return [];
    const id = isReply ? ts : slackMessageId(channel, { clientMsgId: client_msg_id, ts });
    return id === undefined ? [] : [{ id, isReply, text, at: Math.round(Number(ts) * 1_000) }];
  });
}

export async function saidInDiscord(call: ServiceCall, token: string, channelId: string, account: string): Promise<readonly SaidInChat[]> {
  const headers = { authorization: `Bot ${token}` };
  const me = DiscordMeSchema.parse(await (await call('GET', 'https://discord.com/api/v10/users/@me', { headers })).json());
  const messages = DiscordSaidSchema.parse(await (await call('GET', `https://discord.com/api/v10/channels/${channelId}/messages?limit=${MESSAGES}`, { headers })).json());
  return messages.flatMap(({ id, content, timestamp, author }) => {
    const isReply = author.id === me.id;
    return isReply || author.id === account ? [{ id: isReply ? id : `discord_${id}`, isReply, text: content, at: Date.parse(timestamp) }] : [];
  });
}

/** ntfy keeps its messages for some hours. */
export async function saidOnNtfy(call: ServiceCall, token: string | undefined, topicUrl: string, sender: string): Promise<readonly SaidInChat[]> {
  const listed = await call('GET', `${topicUrl.replace(/\/$/, '')}/json?poll=1&since=all`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!listed.ok) throw new Error(`ntfy answered ${listed.status}`);
  return (await listed.text()).split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    const { data } = NtfySaidSchema.safeParse(JSON.parse(line));
    if (!data) return [];
    const isReply = data.tags?.includes(NTFY_SELF_TAG) === true;
    if (!isReply && (data.title ?? data.topic) !== sender) return [];
    return [{ id: isReply ? data.id : `ntfy_${data.id}`, isReply, text: data.message, at: data.time * 1_000 }];
  });
}

/** The user's messages and the replies, the oldest first, without what the machines wrote for each other. */
export function inOrder(said: readonly SaidInChat[]): readonly SaidInChat[] {
  return said.filter(({ text, isReply }) => text.trim() && !(isReply && isSignature(text))).sort((a, b) => a.at - b.at);
}
