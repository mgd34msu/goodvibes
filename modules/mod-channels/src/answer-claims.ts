/**
 * Settles at the chat service which of the user's machines answers a message, for when they can't ask each other. Every
 * machine that got the message does the same here, and only the first one gets `true`. When the service refuses that,
 * the message is answered: twice is better than not at all.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { jsonFrom } from './channel-errors.ts';
import type { AnsweringMachine } from './answer-coordination.ts';
import { toSlack } from './slack-text.ts';
import { NTFY_SELF_TAG } from './whatsapp-ntfy.ts';

export type ServiceCall = (
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  init?: { readonly headers?: Readonly<Record<string, string>>; readonly body?: string; readonly signal?: AbortSignal },
) => Promise<Response>;

const SEEN = { slack: 'eyes', discord: '👀' } as const;
const SLACK_CLAIM = 'goodvibes_answers';
/** Discord sends no notification for such a message. */
const SILENT_FLAG = 1 << 12;
const NTFY_ANSWERS = 'answers-';
/** ntfy may take a moment until it lists what it was sent. */
const NTFY_LOOKS = 10;
const NTFY_LOOK_MS = 500;

const MarkerSchema = z.object({ id: z.string(), content: z.string() });
const ReactedSchema = z.object({ reactions: z.array(z.object({ me: z.boolean(), emoji: z.object({ name: z.string().nullable() }) })).optional() });
const SlackAnswerSchema = z.object({ ok: z.boolean(), error: z.string().optional(), ts: z.string().optional() });
const SlackHistorySchema = z.object({
  messages: z.array(z.object({
    ts: z.string(),
    metadata: z.object({ event_type: z.string(), event_payload: z.record(z.string(), z.unknown()).optional() }).optional(),
  })),
});
const NtfyMessageSchema = z.object({ id: z.string(), tags: z.array(z.string()).optional() });

const signature = ({ name, nodeId }: AnsweringMachine): string => `${name} answers this. (${nodeId.slice(-8)})`;

/** Whether GoodVibes wrote this only to say who answers. */
export function isSignature(text: string): boolean {
  return / answers this\. \([^()\s]{1,8}\)$/.test(text);
}

/** Whether a Slack message carries the mark of this account. */
export function isMarkedInSlack(reactions: readonly { readonly name: string; readonly users?: readonly string[] | undefined }[] = [], userId: string): boolean {
  return reactions.some(({ name, users }) => name === SEEN.slack && users?.includes(userId) === true);
}

export function isMarkedInDiscord(message: unknown): boolean {
  const { reactions = [] } = ReactedSchema.safeParse(message).data ?? {};
  return reactions.some(({ me, emoji }) => me && emoji.name === SEEN.discord);
}

/** The message that this one on ntfy is the mark of. */
export function markedOnNtfy(tags: readonly string[]): string | undefined {
  return tags.find((tag) => tag.startsWith(NTFY_ANSWERS))?.slice(NTFY_ANSWERS.length);
}

/**
 * Slack takes the same reaction only once. Where the app must not react, each machine writes a short message that names
 * the one it answers, and the first of them counts; the others take theirs back.
 */
export async function markInSlack(call: ServiceCall, token: string, channel: string, timestamp: string, me: AnsweringMachine): Promise<boolean> {
  const ask = async (method: string, body: Readonly<Record<string, unknown>>): Promise<unknown> => jsonFrom('Slack', await call('POST', `https://slack.com/api/${method}`, {
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
    body: JSON.stringify({ channel, ...body }),
  }));
  const reacted = SlackAnswerSchema.safeParse(await ask('reactions.add', { timestamp, name: SEEN.slack })).data;
  if (reacted?.ok) return true;
  if (reacted?.error === 'already_reacted') return false;
  const said = SlackAnswerSchema.safeParse(await ask('chat.postMessage', {
    text: toSlack(signature(me)), metadata: { event_type: SLACK_CLAIM, event_payload: { message: timestamp } },
  })).data;
  if (!said?.ok || !said.ts) return true;
  const listed = SlackHistorySchema.safeParse(await ask('conversations.history', { oldest: timestamp, limit: 100, include_all_metadata: true })).data;
  const claims = (listed?.messages ?? [])
    .filter(({ metadata }) => metadata?.event_type === SLACK_CLAIM && metadata.event_payload?.['message'] === timestamp)
    .map(({ ts }) => ts).sort((a, b) => Number(a) - Number(b));
  const isMine = claims[0] === undefined || claims[0] === said.ts;
  if (!isMine || !claims.length) await ask('chat.delete', { ts: said.ts });
  return isMine;
}

/**
 * Discord gives every machine the message, and takes the same reaction from each of them. But it makes only one message
 * for a nonce and shows it to whoever sends another one, so a short one that is deleted at once settles it. The reaction
 * stays for a machine that comes later.
 */
export async function markInDiscord(call: ServiceCall, token: string, channelId: string, messageId: string, me: AnsweringMachine): Promise<boolean> {
  const messages = `https://discord.com/api/v10/channels/${channelId}/messages`;
  const authorization = `Bot ${token}`;
  const made = await call('POST', messages, {
    headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify({ content: signature(me), nonce: `gv${messageId}`, enforce_nonce: true, flags: SILENT_FLAG, allowed_mentions: { parse: [] } }),
  });
  const marker = MarkerSchema.safeParse(await jsonFrom('Discord', made)).data;
  if (!made.ok || !marker) return true;
  if (marker.content !== signature(me)) return false;
  const remove = (): Promise<Response> => call('DELETE', `${messages}/${marker.id}`, { headers: { authorization } });
  const found = await call('GET', `${messages}/${messageId}`, { headers: { authorization } });
  if (isMarkedInDiscord(await jsonFrom('Discord', found))) {
    await remove();
    return false;
  }
  // Where the bot must not react, the short message stays.
  void call('PUT', `${messages}/${messageId}/reactions/${encodeURIComponent(SEEN.discord)}/@me`, { headers: { authorization } })
    .then((reacted) => (reacted.ok ? remove() : undefined)).catch(() => {});
  return true;
}

/**
 * ntfy sends a topic to every machine, but lists its messages in one order for all of them: the first one to say that it
 * answers does. They say so in a topic of their own, or in the same one when nothing else may be written to.
 */
export async function markOnNtfy(
  call: ServiceCall,
  token: string | undefined,
  topicUrl: string,
  message: { readonly id: string; readonly since: string },
  me: AnsweringMachine,
): Promise<boolean> {
  const authorization: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const own = `gv${createHash('sha256').update(`goodvibes-answers-v1\0${topicUrl}`).digest('hex').slice(0, 32)}`;
  const about = `${NTFY_ANSWERS}${message.id}`;
  for (const topic of [new URL(own, topicUrl).toString(), topicUrl.replace(/\/$/, '')]) {
    const said = await call('POST', topic, {
      headers: { ...authorization, 'content-type': 'text/plain; charset=utf-8', 'x-tags': `${NTFY_SELF_TAG},${about}`, 'x-priority': '1' },
      body: signature(me),
    });
    if (said.status === 401 || said.status === 403) {
      await said.body?.cancel();
      continue;
    }
    const mine = NtfyMessageSchema.safeParse(await jsonFrom('ntfy', said)).data?.id;
    for (let look = 0; said.ok && mine && look < NTFY_LOOKS; look += 1) {
      if (look > 0) await Bun.sleep(NTFY_LOOK_MS);
      const listed = await (await call('GET', `${topic}/json?poll=1&since=${message.since}`, { headers: authorization })).text();
      const claims = listed.split('\n').flatMap((line) => {
        if (!line.includes(about)) return [];
        const claim = NtfyMessageSchema.safeParse(JSON.parse(line)).data;
        return claim?.tags?.includes(about) ? [claim.id] : [];
      });
      if (claims.includes(mine)) return claims[0] === mine;
    }
    return true;
  }
  return true;
}
