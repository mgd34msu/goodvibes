/**
 * Slack and Discord bring a message only to whoever is connected when it is written. What was written while nothing was
 * is asked for here each time a connection begins, and comes before what is new, in its order and once.
 */
import { z } from 'zod';
import { unrefTimer } from '@goodvibes/contracts';
import { MAX_LIST_PAGE_BYTES, readBoundedJsonStrict, readBoundedTextStream } from '@goodvibes/sandbox';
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

/** How long something is asked for. */
interface Asking {
  readonly signal: AbortSignal;
  /** Ends early when nobody asks any more. */
  readonly pause: (ms: number) => Promise<void>;
}

/** What a chat service has kept of one channel. Each request is repeated until it is answered. */
export interface ChannelHistory {
  /** Where the channel ends now. */
  end(asking: Asking): Promise<string>;
  /** What was written after `position`, the oldest first. */
  since(position: string, asking: Asking): AsyncIterable<WrittenMessage>;
  /** The replies after `position` to any message of the channel, however old. All of the channel is read for them. */
  replies?(position: string, asking: Asking): AsyncIterable<WrittenMessage>;
}

/** The service shows nothing of what was written before, and asking once more changes nothing. */
class HistoryHiddenError extends Error {}

/** The service wants to be left alone for a while. */
class HistoryLaterError extends Error {
  constructor(message: string, readonly waitMs: number | undefined) {
    super(message);
  }
}

/** The same request would only get the same answer. */
class HistoryRefusedError extends Error {}

class PageTooLongError extends HistoryRefusedError {}

const RETRY_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const RETRY_MAX_DOUBLINGS = 6;
/** A timer takes no longer time. */
const MAX_PAUSE_MS = 2 ** 31 - 1;
/** After a shorter interruption than this, the whole channel is not read at once for the replies it may have brought. */
const SHORT_AWAY_MS = 5 * 60_000;
const REPLIES_EVERY_MS = 24 * 60 * 60_000;

const retryAfter = (attempt: number): number => Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** Math.min(attempt, RETRY_MAX_DOUBLINGS));

/** Positions are digits, for Slack with as many behind the point each time. */
export function isLater(position: string, than: string | undefined): boolean {
  if (than === undefined) return true;
  return position.length === than.length ? position > than : position.length > than.length;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const end = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, Math.min(ms, MAX_PAUSE_MS));
    unrefTimer(timer);
    signal.addEventListener('abort', end, { once: true });
  });
}

/** Makes the same request again until it is answered, so that what was read before it is not asked for once more. */
async function answered<T>(ask: () => Promise<T>, asking: Asking): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    asking.signal.throwIfAborted();
    try {
      return await ask();
    } catch (err) {
      if (asking.signal.aborted || err instanceof HistoryHiddenError || err instanceof HistoryRefusedError) throw err;
      await asking.pause((err instanceof HistoryLaterError ? err.waitMs : undefined) ?? retryAfter(attempt));
    }
  }
}

export interface MissedMessagesOptions {
  readonly history: ChannelHistory;
  /** Up to where the channel was heard, also before a restart. */
  readonly heard: () => string | undefined;
  readonly keep: (position: string) => void;
  /** From where on replies in old threads may be missing still, also before a restart. */
  readonly repliesMissing: () => string | undefined;
  readonly keepRepliesMissing: (position: string | undefined) => void;
  readonly take: (message: NonNullable<WrittenMessage['message']>, position: string) => Promise<unknown>;
  /** What is in the way of what was missed has changed. */
  readonly onChanged: () => void;
}

export class MissedMessages {
  /** Why the service does not show what was written before, for the user. */
  problem: string | undefined;
  private readonly over = new AbortController();
  private round = new AbortController();
  /** Everything that has arrived so far is kept, or was not for GoodVibes. */
  private settled: Promise<unknown> = Promise.resolve();
  /** What arrives now waits for this, so that what was missed comes first. */
  private before: Promise<void> | undefined;
  /** Nothing is missing before what arrives now. */
  private isComplete = false;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** When there was a sign of life last, while the connection is gone. */
  private goneSince: number | undefined;
  /** The whole channel is to be read for replies as soon as the rest has arrived. */
  private isReadingDue = true;
  /** When replies in old threads began to be missing, after the last time the whole channel was read. */
  private missingSince: number | undefined;
  private reading: { missingFrom?: string } | undefined;

  constructor(private readonly options: MissedMessagesOptions) {}

  /** The connection has begun, maybe again. */
  begin(): void {
    if (this.over.signal.aborted) return;
    clearTimeout(this.retry);
    if (this.goneSince !== undefined && Date.now() - this.goneSince > SHORT_AWAY_MS) this.isReadingDue = true;
    this.goneSince = undefined;
    this.isComplete = false;
    this.round.abort();
    this.round = new AbortController();
    const { signal } = this.round;
    const { promise: before, resolve } = Promise.withResolvers<void>();
    this.before = before;
    const goOn = (): void => {
      resolve();
      if (this.before === before) this.before = undefined;
    };
    this.settled = this.settled.then(() => this.fetch({
      signal,
      pause: (ms) => {
        // What is new doesn't wait for a service that refuses to show the rest.
        goOn();
        return pause(ms, signal);
      },
    })).finally(goOn);
  }

  /** The connection is gone, so what is written from now on is missing. */
  interrupted(aliveAt = Date.now()): void {
    this.isComplete = false;
    this.goneSince ??= aliveAt;
  }

  stop(): void {
    this.over.abort();
    this.round.abort();
    clearTimeout(this.retry);
  }

  /** Passes on what has just arrived, once what was written before it has been. */
  live<T>(position: string | undefined, pass: () => Promise<T>): Promise<T> {
    const passed = this.before ? this.before.then(pass) : pass();
    this.settled = Promise.all([passed.then(() => true, isDroppedInbound), this.settled]).then(([isSettled]) => {
      // One that could not be kept is asked for once more.
      if (!isSettled) this.askLater();
      else if (position !== undefined && this.isComplete) this.heardUpTo(position);
    });
    return passed;
  }

  private heardUpTo(position: string): void {
    if (!this.over.signal.aborted && isLater(position, this.options.heard())) this.options.keep(position);
  }

  private async fetch(asking: Asking): Promise<void> {
    if (asking.signal.aborted) return;
    const { history, heard } = this.options;
    try {
      const from = heard();
      if (from === undefined) {
        // From now on. What the channel holds from before it was set up is not for GoodVibes.
        this.heardUpTo(await history.end(asking));
      } else {
        this.repliesMissingFrom(from);
        for await (const written of history.since(from, asking)) {
          if (asking.signal.aborted) return;
          await this.take(written);
          this.heardUpTo(written.position);
        }
      }
      if (asking.signal.aborted) return;
      this.attempt = 0;
      this.isComplete = true;
      this.tell(undefined);
      void this.readForReplies();
    } catch (err) {
      if (asking.signal.aborted) return;
      if (err instanceof HistoryHiddenError) this.tell(err.message);
      else this.askLater();
    }
  }

  private async take({ message, position }: WrittenMessage): Promise<void> {
    if (!message) return;
    try {
      await this.options.take(message, position);
    } catch (err) {
      if (!isDroppedInbound(err)) throw err;
    }
  }

  private repliesMissingFrom(position: string): void {
    const { history, repliesMissing, keepRepliesMissing } = this.options;
    if (!history.replies) return;
    // It may be past them already.
    if (this.reading) this.reading.missingFrom ??= position;
    this.missingSince ??= Date.now();
    if (repliesMissing() === undefined) keepRepliesMissing(position);
  }

  /**
   * Services list an old message with new replies where the message stands, so the whole channel has to be read for
   * them. That goes on beside everything else, also while the connection comes and goes. When the connection was only
   * gone for a moment, as Slack does it every few hours, once a day is enough.
   */
  private async readForReplies(): Promise<void> {
    const { history, repliesMissing, keepRepliesMissing } = this.options;
    const { signal } = this.over;
    const from = repliesMissing();
    if (!history.replies || from === undefined || this.reading) return;
    if (!this.isReadingDue && Date.now() - (this.missingSince ?? 0) < REPLIES_EVERY_MS) return;
    const reading: { missingFrom?: string } = {};
    this.reading = reading;
    this.isReadingDue = false;
    try {
      for await (const reply of history.replies(from, { signal, pause: (ms) => pause(ms, signal) })) await this.take(reply);
      if (signal.aborted) return;
      this.missingSince = reading.missingFrom === undefined ? undefined : Date.now();
      keepRepliesMissing(reading.missingFrom);
    } catch (err) {
      if (signal.aborted) return;
      // They stay missing, and are looked for when the connection begins the next time.
      this.isReadingDue = true;
      if (err instanceof HistoryHiddenError) this.tell(err.message);
    } finally {
      this.reading = undefined;
    }
  }

  private askLater(): void {
    this.isComplete = false;
    if (this.over.signal.aborted) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.begin(), retryAfter(this.attempt));
    this.attempt += 1;
    unrefTimer(this.retry);
  }

  private tell(problem: string | undefined): void {
    if (this.over.signal.aborted || this.problem === problem) return;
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

/** The most that Slack gives at once. */
const SLACK_PAGE = 999;
/** So many messages from before are looked at for new replies before what was missed goes on. */
const SLACK_THREADS_BEFORE = 100;
/** Slack takes about 50 such requests a minute from an app. Some are left for what is new. */
const SLACK_READING_PACE_MS = 1_500;
/** The apps are told to ask for what is written in a channel, a private channel or a direct message with these. */
const SLACK_SCOPES: Readonly<Record<string, string>> = { C: 'channels:history', G: 'groups:history', D: 'im:history' };
const SLACK_FOR_NOW = /^(?:rate_?limited|internal_error|fatal_error|service_unavailable|request_timeout)$/;
/** They mean the same next time. After anything else it is asked from the beginning once more. */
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
  const ask = (method: string, params: Readonly<Record<string, string>>, asking: Asking): Promise<z.infer<typeof SlackPageSchema>> => answered(async () => {
    const bearer = await token();
    if (!bearer) throw new HistoryHiddenError('What was written before can\'t be read without SLACK_BOT_TOKEN.');
    const resp = await call('POST', `https://slack.com/api/${method}`, {
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${bearer}` },
      body: new URLSearchParams(params).toString(),
      signal: asking.signal,
    });
    if (!resp.ok) throw await refused('Slack', resp);
    const { text, truncated } = await readBoundedTextStream(resp, MAX_LIST_PAGE_BYTES);
    if (truncated) throw new PageTooLongError('Slack sent too much at once');
    const page = SlackPageSchema.parse(JSON.parse(text));
    if (page.ok) return page;
    const { error = 'unknown_error' } = page;
    if (error === 'missing_scope') {
      throw new HistoryHiddenError(`What is written while GoodVibes is off can't be fetched: the Slack app needs the permission ${SLACK_SCOPES[channel[0] ?? ''] ?? SLACK_SCOPES['C']}.`);
    }
    if (SLACK_FOR_GOOD.test(error)) throw new HistoryHiddenError(`What is written while GoodVibes is off can't be fetched: ${refusalSaid('Slack', error)}.`);
    // It was deleted meanwhile.
    if (error === 'thread_not_found') return { ok: true };
    throw SLACK_FOR_NOW.test(error) ? new HistoryLaterError(refusalSaid('Slack', error), undefined) : new HistoryRefusedError(refusalSaid('Slack', error));
  }, asking);

  async function* pages(method: string, params: Readonly<Record<string, string>>, asking: Asking): AsyncGenerator<SlackMessage[]> {
    for (let cursor = '', limit = SLACK_PAGE; ;) {
      let page: z.infer<typeof SlackPageSchema>;
      try {
        page = await ask(method, { channel, limit: String(limit), ...params, ...(cursor ? { cursor } : {}) }, asking);
      } catch (err) {
        if (!(err instanceof PageTooLongError) || limit === 1) throw err;
        limit = Math.ceil(limit / 2);
        continue;
      }
      yield slackMessages(page.messages);
      cursor = page.has_more ? page.response_metadata?.next_cursor ?? '' : '';
      if (!cursor) return;
    }
  }
  /** What was written after `position` in the threads of these messages. */
  const repliesTo = async (messages: Iterable<SlackMessage>, position: string, asking: Asking): Promise<SlackMessage[]> => {
    const found: SlackMessage[] = [];
    for (const { ts, latest_reply: latest } of messages) {
      if (latest === undefined || !isLater(latest, position)) continue;
      for await (const page of pages('conversations.replies', { ts, oldest: position }, asking)) found.push(...page.filter((m) => isLater(m.ts, position)));
    }
    return found;
  };
  let appId: string | undefined;
  async function* inOrder(messages: Iterable<SlackMessage>, asking: Asking): AsyncGenerator<WrittenMessage> {
    const sorted = [...messages].sort((a, b) => (isLater(a.ts, b.ts) ? 1 : -1));
    if (!hearsAll() && sorted.some(isWrittenByPerson)) appId ??= (await ask('auth.test', {}, asking)).user_id ?? '';
    const mention = hearsAll() ? '' : `<@${appId}`;
    for (const m of sorted) {
      const id = slackMessageId(channel, { clientMsgId: m.client_msg_id, ts: m.ts });
      yield { position: m.ts, message: id && isWrittenByPerson(m) && m.text.includes(mention) ? { id, sender: m.user, content: m.text } : undefined };
    }
  }
  return {
    end: async (asking) => slackMessages((await ask('conversations.history', { channel, limit: '1' }, asking)).messages)[0]?.ts ?? '0',
    async *since(position, asking) {
      const written = new Map<string, SlackMessage>();
      // Slack lists the newest first, whichever way it is asked, so all pages are needed before the first message goes on.
      for await (const page of pages('conversations.history', { oldest: position }, asking)) for (const m of page) written.set(m.ts, m);
      // A thread is only listed by its first message, which may be from before.
      const before = position === '0' ? [] : slackMessages(
        (await ask('conversations.history', { channel, limit: String(SLACK_THREADS_BEFORE), latest: position, inclusive: 'true' }, asking)).messages,
      );
      for (const m of await repliesTo([...before, ...written.values()], position, asking)) written.set(m.ts, m);
      yield* inOrder(written.values(), asking);
    },
    async *replies(position, asking) {
      for await (const page of pages('conversations.history', {}, asking)) {
        yield* inOrder(await repliesTo(page, position, asking), asking);
        await asking.pause(SLACK_READING_PACE_MS);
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
  const ask = (path: string, asking: Asking): Promise<unknown> => answered(async () => {
    const resp = await call('GET', `https://discord.com/api/v10/channels/${channel}${path}`, {
      headers: { authorization: `Bot ${await token() ?? ''}` },
      signal: asking.signal,
    });
    if (resp.status === 403) {
      await resp.body?.cancel();
      throw new HistoryHiddenError(DISCORD_HIDES);
    }
    if (!resp.ok) throw await refused('Discord', resp);
    return readBoundedJsonStrict(resp, MAX_LIST_PAGE_BYTES, 'Discord');
  }, asking);
  const messages = async (query: string, asking: Asking): Promise<{ readonly id: string }[]> => (
    z.array(z.object({ id: z.string() }).passthrough()).parse(await ask(`/messages?${query}`, asking))
  );
  const end = async (asking: Asking): Promise<string> => {
    const last = (await messages('limit=1', asking))[0]?.id;
    if (last !== undefined) return last;
    // Without the permission Discord shows an empty list and says nothing.
    if (DiscordChannelSchema.parse(await ask('', asking)).last_message_id) throw new HistoryHiddenError(DISCORD_HIDES);
    return '0';
  };
  return {
    end,
    async *since(position, asking) {
      // With the last one that was heard, so that an empty list says something.
      let after = BigInt(position) > 0n ? BigInt(position) - 1n : 0n;
      for (let isFirst = true; ; isFirst = false) {
        const page = await messages(`limit=${DISCORD_PAGE}&after=${after}`, asking);
        if (isFirst && page.length === 0) await end(asking);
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
