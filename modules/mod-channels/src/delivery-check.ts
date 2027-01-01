/** Whether a message has arrived whose answer got lost, asked of the service it went to. */
import { z } from 'zod';
import type { ServiceCall } from './answer-claims.ts';
import { jsonFrom } from './channel-errors.ts';
import { NTFY_SELF_TAG } from './whatsapp-ntfy.ts';

export interface Asked {
  readonly call: ServiceCall;
  /** The number the message was sent with. */
  readonly id: string;
  readonly text: string;
  /** When it went out, by the clock of this computer. */
  readonly since: number;
  /** Gets the number the service gave it. */
  readonly onFound: (id: string) => void;
  /** Whether a message with this number of the service is known to be another one. */
  readonly isAnother: (id: string) => boolean;
}

/** As many as Slack and Discord give out at once. */
const PAGE = 100;
/** What stands with a message in Slack for GoodVibes only. */
export const SLACK_MESSAGE = 'goodvibes_message';
/** A service gives its time in whole seconds. */
const CLOCK_MARGIN_MS = 2_000;

const SlackPageSchema = z.object({
  ok: z.literal(true),
  has_more: z.boolean().optional(),
  messages: z.array(z.object({
    ts: z.string(),
    metadata: z.object({ event_type: z.string(), event_payload: z.record(z.string(), z.unknown()).optional() }).optional(),
  })),
});
const DiscordMeSchema = z.object({ id: z.string() });
const DiscordPageSchema = z.array(z.object({ id: z.string(), content: z.string(), timestamp: z.string(), author: z.object({ id: z.string() }) }));
const NtfyLineSchema = z.object({
  id: z.string(),
  time: z.number(),
  event: z.literal('message'),
  message: z.string(),
  sequence_id: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

/** `since` by the clock of the service, which may go otherwise than the one here. */
export function sinceThere(resp: Response, since: number): number {
  const there = Date.parse(resp.headers.get('date') ?? '');
  return since - CLOCK_MARGIN_MS + (Number.isNaN(there) ? 0 : there - Date.now());
}

/** What was not found among the newest messages is not there when they go back far enough. */
export function notAmong(times: readonly number[], hasMore: boolean, since: number): false | undefined {
  return !hasMore || times.some((time) => time < since) ? false : undefined;
}

export async function hasArrivedInSlack({ call, id, since, onFound }: Asked, token: string, channel: string): Promise<boolean | undefined> {
  const resp = await call('POST', 'https://slack.com/api/conversations.history', {
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
    body: JSON.stringify({ channel, limit: PAGE, include_all_metadata: true }),
  });
  const page = SlackPageSchema.safeParse(await jsonFrom('Slack', resp)).data;
  if (!page) return undefined;
  const found = page.messages.find(({ metadata }) => metadata?.event_type === SLACK_MESSAGE && metadata.event_payload?.['id'] === id);
  if (found) onFound(found.ts);
  return found ? true : notAmong(page.messages.map(({ ts }) => Number(ts) * 1_000), page.has_more === true, sinceThere(resp, since));
}

export async function hasArrivedInDiscord({ call, text, since, onFound, isAnother }: Asked, token: string, channelId: string): Promise<boolean | undefined> {
  const headers = { authorization: `Bot ${token}` };
  const me = DiscordMeSchema.safeParse(await jsonFrom('Discord', await call('GET', 'https://discord.com/api/v10/users/@me', { headers }))).data;
  const resp = await call('GET', `https://discord.com/api/v10/channels/${channelId}/messages?limit=${PAGE}`, { headers });
  const messages = DiscordPageSchema.safeParse(await jsonFrom('Discord', resp)).data;
  if (!me || !messages) return undefined;
  const from = sinceThere(resp, since);
  const found = messages.find(({ id, author, content, timestamp }) =>
    author.id === me.id && content.trim() === text.trim() && Date.parse(timestamp) >= from && !isAnother(id));
  if (found) onFound(found.id);
  return found ? true : notAmong(messages.map(({ timestamp }) => Date.parse(timestamp)), messages.length === PAGE, from);
}

/** ntfy lists what it has kept of the last hours, when it keeps anything. */
export async function hasArrivedOnNtfy({ call, id, text, since, onFound, isAnother }: Asked, token: string | undefined, topicUrl: string): Promise<boolean | undefined> {
  const resp = await call('GET', `${topicUrl.replace(/\/$/, '')}/json?poll=1&since=all`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!resp.ok) return undefined;
  const from = sinceThere(resp, since);
  const kept = (await resp.text()).split('\n').flatMap((line) => (line.trim() ? NtfyLineSchema.safeParse(JSON.parse(line)).data ?? [] : []));
  // Only a server that gives no numbers back leaves it to the words.
  const found = kept.find((message) => (message.sequence_id !== undefined ? message.sequence_id === id
    : message.tags?.includes(NTFY_SELF_TAG) === true && message.message.trim() === text.trim() && message.time * 1_000 >= from && !isAnother(message.id)));
  if (found) onFound(found.id);
  // A topic with nothing in it may be one that keeps nothing.
  return found ? true : kept.length > 0 ? false : undefined;
}
