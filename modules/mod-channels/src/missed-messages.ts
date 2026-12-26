/**
 * Slack and Discord bring a message only to whoever is connected when it is written. What was written while nothing was
 * is asked for here each time a connection begins, and comes before what is new, in its order and once.
 */
import { z } from 'zod';
import { unrefTimer } from '@goodvibes/contracts';
import { MAX_LIST_PAGE_BYTES, readBoundedJsonStrict } from '@goodvibes/sandbox';
import type { ServiceCall } from './answer-marks.ts';
import { discordMessageOf } from './discord-gateway.ts';
import { isDroppedInbound } from './own-accounts.ts';
import { refusalOf, refusalSaid } from './refusals.ts';

export interface WrittenMessage {
  /** Where it stands in its channel, as the service counts. */
  readonly position: string;
  /** Missing for one that is not for GoodVibes, as what a bot wrote. */
  readonly message?: { readonly id: string; readonly sender: string; readonly content: string } | undefined;
}

/** What a chat service has kept of one channel. */
export interface ChannelHistory {
  /** Where the channel ends now. */
  end(): Promise<string>;
  /** What was written after `position`, the oldest first. */
  since(position: string): AsyncIterable<WrittenMessage>;
}

/** The service shows nothing of what was written before, and asking once more changes nothing. */
class HistoryHiddenError extends Error {}

/** The service wants to be left alone for a while. */
class HistoryLaterError extends Error {
  constructor(message: string, readonly waitMs: number | undefined) {
    super(message);
  }
}

const RETRY_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const RETRY_MAX_DOUBLINGS = 6;

/** Positions are digits, for Slack with as many behind the point each time. */
export function isLater(position: string, than: string | undefined): boolean {
  if (than === undefined) return true;
  return position.length === than.length ? position > than : position.length > than.length;
}

export interface MissedMessagesOptions {
  readonly history: ChannelHistory;
  /** Up to where the channel was heard, also before a restart. */
  readonly heard: () => string | undefined;
  readonly keep: (position: string) => void;
  readonly take: (message: NonNullable<WrittenMessage['message']>, position: string) => Promise<unknown>;
  /** What is in the way of what was missed has changed. */
  readonly onChanged: () => void;
}

export class MissedMessages {
  /** Why the service does not show what was written before, for the user. */
  problem: string | undefined;
  /** Everything that has arrived so far is kept, or was not for GoodVibes. */
  private settled: Promise<unknown> = Promise.resolve();
  /** While it is asked for what was missed. */
  private fetching: Promise<unknown> | undefined;
  /** Nothing is missing before what arrives now. */
  private isComplete = false;
  private isOver = false;
  private round = 0;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: MissedMessagesOptions) {}

  /** The connection has begun, maybe again. */
  begin(): void {
    if (this.isOver) return;
    clearTimeout(this.retry);
    this.isComplete = false;
    this.round += 1;
    const { round } = this;
    const fetched = this.settled.then(() => this.fetch(round));
    this.settled = fetched;
    this.fetching = fetched;
    void fetched.then(() => {
      if (this.fetching === fetched) this.fetching = undefined;
    });
  }

  /** The connection is gone, so what is written from now on is missing. */
  interrupted(): void {
    this.isComplete = false;
  }

  stop(): void {
    this.isOver = true;
    clearTimeout(this.retry);
  }

  /** Passes on what has just arrived, once what was written before it has been. */
  live<T>(position: string | undefined, pass: () => Promise<T>): Promise<T> {
    const passed = this.fetching ? this.fetching.then(pass) : pass();
    this.settled = Promise.all([passed.then(() => true, isDroppedInbound), this.settled]).then(([isSettled]) => {
      // One that could not be kept is asked for once more.
      if (!isSettled) this.askLater();
      else if (position !== undefined && this.isComplete) this.heardUpTo(position);
    });
    return passed;
  }

  private heardUpTo(position: string): void {
    if (!this.isOver && isLater(position, this.options.heard())) this.options.keep(position);
  }

  private async fetch(round: number): Promise<void> {
    if (this.isOver || round !== this.round) return;
    const { history, heard, take } = this.options;
    try {
      const from = heard();
      if (from === undefined) {
        // From now on. What the channel holds from before it was set up is not for GoodVibes.
        this.heardUpTo(await history.end());
      } else {
        for await (const { position, message } of history.since(from)) {
          if (this.isOver) return;
          if (message) {
            try {
              await take(message, position);
            } catch (err) {
              if (!isDroppedInbound(err)) throw err;
            }
          }
          this.heardUpTo(position);
        }
      }
      this.attempt = 0;
      this.isComplete = round === this.round;
      this.tell(undefined);
    } catch (err) {
      if (this.isOver || round !== this.round) return;
      if (err instanceof HistoryHiddenError) this.tell(err.message);
      else this.askLater(err instanceof HistoryLaterError ? err.waitMs : undefined);
    }
  }

  private askLater(waitMs?: number): void {
    this.isComplete = false;
    if (this.isOver) return;
    clearTimeout(this.retry);
    const delay = waitMs ?? Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** Math.min(this.attempt, RETRY_MAX_DOUBLINGS));
    this.attempt += 1;
    this.retry = setTimeout(() => this.begin(), delay);
    unrefTimer(this.retry);
  }

  private tell(problem: string | undefined): void {
    if (this.isOver || this.problem === problem) return;
    this.problem = problem;
    this.options.onChanged();
  }
}

/** An answer that was refused, as an error that says whether it is worth asking again. */
async function refused(service: string, resp: Response): Promise<Error> {
  const { text, waitMs } = await refusalOf(service, resp);
  return resp.status === 401 || resp.status === 403 || resp.status === 404
    ? new HistoryHiddenError(`${service} doesn't show what was written before: ${text}.`)
    : new HistoryLaterError(text, waitMs);
}

// --- Slack ---

const SLACK_PAGE = 100;
/** The apps are told to ask for what is written in a channel, a private channel or a direct message with these. */
const SLACK_SCOPES: Readonly<Record<string, string>> = { C: 'channels:history', G: 'groups:history', D: 'im:history' };
/** They mean the same next time. Anything else Slack says may pass. */
const SLACK_FOR_GOOD = /^(?:missing_scope|not_in_channel|channel_not_found|no_permission|invalid_auth|not_authed|account_inactive|token_revoked|token_expired|access_denied|method_not_supported_for_channel_type|not_allowed_token_type|enterprise_is_restricted|team_access_not_granted|ekm_access_denied)$/;
const SLACK_SUBTYPES: ReadonlySet<string> = new Set(['file_share', 'thread_broadcast']);

const SlackMessageSchema = z.object({
  ts: z.string(),
  user: z.string().optional(),
  text: z.string().optional(),
  subtype: z.string().optional(),
  bot_id: z.string().optional(),
  client_msg_id: z.string().optional(),
  latest_reply: z.string().optional(),
});
type SlackMessage = z.infer<typeof SlackMessageSchema>;
const SlackPageSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  user_id: z.string().optional(),
  messages: z.array(z.unknown()).optional(),
  has_more: z.boolean().optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});

/** The number a Slack message is known by here, the same for the events about it and in the list of what was written. */
export function slackMessageId(channel: string, { clientMsgId, ts }: { readonly clientMsgId?: string | undefined; readonly ts?: string | undefined }): string | undefined {
  if (clientMsgId) return `slack_cmsg_${clientMsgId}`;
  return ts ? `slack_ts_${channel}_${ts}` : undefined;
}

export function slackHistory({ call, token, channel, hearsAll }: {
  readonly call: ServiceCall;
  readonly token: () => Promise<string | undefined>;
  readonly channel: string;
  /** Whether Slack brings everything that is written there, and not only what mentions the app. */
  readonly hearsAll: () => boolean;
}): ChannelHistory {
  const ask = async (method: string, params: Readonly<Record<string, string>>): Promise<z.infer<typeof SlackPageSchema>> => {
    const bearer = await token();
    if (!bearer) throw new HistoryHiddenError('What was written before can\'t be read without SLACK_BOT_TOKEN.');
    const resp = await call('POST', `https://slack.com/api/${method}`, {
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${bearer}` },
      body: new URLSearchParams(params).toString(),
    });
    if (!resp.ok) throw await refused('Slack', resp);
    const page = SlackPageSchema.parse(await readBoundedJsonStrict(resp, MAX_LIST_PAGE_BYTES, 'Slack'));
    if (page.ok) return page;
    const { error = 'unknown_error' } = page;
    if (error === 'missing_scope') {
      throw new HistoryHiddenError(`What is written while GoodVibes is off can't be fetched: the Slack app needs the permission ${SLACK_SCOPES[channel[0] ?? ''] ?? SLACK_SCOPES['C']}.`);
    }
    if (SLACK_FOR_GOOD.test(error)) throw new HistoryHiddenError(`What is written while GoodVibes is off can't be fetched: ${refusalSaid('Slack', error)}.`);
    throw new HistoryLaterError(refusalSaid('Slack', error), undefined);
  };
  /** Slack lists the newest first, whichever way it is asked, so all pages are needed before the first message goes on. */
  const all = async (method: string, params: Readonly<Record<string, string>>): Promise<SlackMessage[]> => {
    const messages: SlackMessage[] = [];
    for (let cursor = ''; ;) {
      const page = await ask(method, { channel, limit: String(SLACK_PAGE), ...params, ...(cursor ? { cursor } : {}) });
      messages.push(...slackMessages(page.messages));
      cursor = page.has_more ? page.response_metadata?.next_cursor ?? '' : '';
      if (!cursor) return messages;
    }
  };
  return {
    end: async () => slackMessages((await ask('conversations.history', { channel, limit: '1' })).messages)[0]?.ts ?? '0',
    async *since(position) {
      const written = new Map((await all('conversations.history', { oldest: position })).map((m) => [m.ts, m]));
      // A thread is only listed by its first message, which may be from before.
      const before = position === '0' ? [] : slackMessages(
        (await ask('conversations.history', { channel, limit: String(SLACK_PAGE), latest: position, inclusive: 'true' })).messages,
      );
      const threads = [...before, ...written.values()].filter(({ latest_reply: reply }) => reply !== undefined && isLater(reply, position));
      for (const { ts } of threads) {
        for (const m of await all('conversations.replies', { ts, oldest: position })) if (isLater(m.ts, position)) written.set(m.ts, m);
      }
      const inOrder = [...written.values()].sort((a, b) => (isLater(a.ts, b.ts) ? 1 : -1));
      const mention = hearsAll() || !inOrder.some(isWrittenByPerson) ? '' : `<@${(await ask('auth.test', {})).user_id ?? ''}`;
      for (const m of inOrder) {
        const id = slackMessageId(channel, { clientMsgId: m.client_msg_id, ts: m.ts });
        yield { position: m.ts, message: id && isWrittenByPerson(m) && m.text.includes(mention) ? { id, sender: m.user, content: m.text } : undefined };
      }
    },
  };
}

function slackMessages(listed: readonly unknown[] = []): SlackMessage[] {
  return listed.flatMap((m) => SlackMessageSchema.safeParse(m).data ?? []);
}

function isWrittenByPerson(m: SlackMessage): m is SlackMessage & { readonly user: string; readonly text: string } {
  return !m.bot_id && (m.subtype === undefined || SLACK_SUBTYPES.has(m.subtype)) && Boolean(m.user && m.text?.trim());
}

// --- Discord ---

const DISCORD_PAGE = 100;
const DiscordChannelSchema = z.object({ last_message_id: z.string().nullish() });
const DISCORD_HIDES = 'What is written while GoodVibes is off can\'t be fetched: the Discord bot needs the permission "Read Message History" in this channel.';

export function discordHistory({ call, token, channel }: {
  readonly call: ServiceCall;
  readonly token: () => Promise<string | undefined>;
  readonly channel: string;
}): ChannelHistory {
  const ask = async (path: string): Promise<unknown> => {
    const resp = await call('GET', `https://discord.com/api/v10/channels/${channel}${path}`, { headers: { authorization: `Bot ${await token() ?? ''}` } });
    if (resp.status === 403) {
      await resp.body?.cancel();
      throw new HistoryHiddenError(DISCORD_HIDES);
    }
    if (!resp.ok) throw await refused('Discord', resp);
    return readBoundedJsonStrict(resp, MAX_LIST_PAGE_BYTES, 'Discord');
  };
  const messages = async (query: string): Promise<{ readonly id: string }[]> => z.array(z.object({ id: z.string() }).passthrough()).parse(await ask(`/messages?${query}`));
  const end = async (): Promise<string> => {
    const last = (await messages('limit=1'))[0]?.id;
    if (last !== undefined) return last;
    // Without the permission Discord shows an empty list and says nothing.
    if (DiscordChannelSchema.parse(await ask('')).last_message_id) throw new HistoryHiddenError(DISCORD_HIDES);
    return '0';
  };
  return {
    end,
    async *since(position) {
      // With the last one that was heard, so that an empty list says something.
      let after = BigInt(position) > 0n ? BigInt(position) - 1n : 0n;
      for (let isFirst = true; ; isFirst = false) {
        const page = await messages(`limit=${DISCORD_PAGE}&after=${after}`);
        if (isFirst && page.length === 0) await end();
        const inOrder = page.sort((a, b) => (isLater(a.id, b.id) ? 1 : -1));
        for (const raw of inOrder) {
          if (!isLater(raw.id, position)) continue;
          const m = discordMessageOf({ channel_id: channel, ...raw });
          const isForGoodVibes = m !== undefined && !m.isBot && !m.isSystem;
          yield { position: raw.id, message: isForGoodVibes ? { id: `discord_${m.id}`, sender: `discord:${m.authorId}`, content: m.content } : undefined };
        }
        const last = inOrder.at(-1);
        if (!last || page.length < DISCORD_PAGE) return;
        after = BigInt(last.id);
      }
    },
  };
}
