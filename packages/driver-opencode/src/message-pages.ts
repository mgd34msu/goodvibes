/** Reads what OpenCode has stored. The messages of a long conversation come to hundreds of megabytes, so they are read in pages. */
import type { KnownPosition } from '@goodvibes/driver-core';
import { isLongJson, parseLongJson, readBoundedTextStrict, readFittingText, TooLargeError } from '@goodvibes/sandbox';
import { discardBody, refusalOf, requestOpenCode, type OpenCodeServer } from './session-controls.ts';

type Fields = Readonly<Record<string, unknown>>;

const MESSAGES_AT_ONCE = 100;
/** A page with more than this is read in smaller ones. */
const PAGE_BYTES = 32 * 1024 * 1024;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

/** A message of OpenCode 1. */
export interface OpenCodeMessage {
  readonly info: Fields;
  readonly parts: readonly Fields[];
}

export function openCodeMessage(value: unknown): OpenCodeMessage {
  const { info, parts } = record(value);
  return { info: record(info), parts: (Array.isArray(parts) ? parts : []).map(record) };
}

export const createdAt = (about: Fields): number => Number(record(about['time'])['created']) || 0;

/** The place in the conversation where this message of OpenCode, or what OpenCode 1 says about it, is the last. */
export const positionOf = (about: Fields): KnownPosition => ({ lastId: String(about['id']), at: createdAt(about) });

export interface OpenCodeAnswer {
  readonly body: unknown;
  readonly headers: Headers;
  readonly bytes: number;
}

export interface GetOptions {
  readonly query: Readonly<Record<string, string | number | undefined>>;
  /** Without it, an answer can be of any size that there is memory for. */
  readonly maxBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Undefined when the server has nothing at this address; OpenCode 1 answers there with its web page. */
export async function getFromOpenCode(server: OpenCodeServer, path: string, { query, maxBytes, signal }: GetOptions): Promise<OpenCodeAnswer | undefined> {
  const asked = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) if (value !== undefined) asked.set(name, String(value));
  const response = await requestOpenCode(server, 'GET', asked.size > 0 ? `${path}?${asked.toString()}` : path, { signal });
  if (response.status === 404 || (response.ok && !response.headers.get('content-type')?.includes('json'))) {
    await discardBody(response);
    return undefined;
  }
  if (!response.ok) throw new Error(await refusalOf(response));
  const what = 'The answer of OpenCode';
  const text = maxBytes === undefined ? await readFittingText(response, what) : await readBoundedTextStrict(response, maxBytes, what);
  return { body: isLongJson(text) ? await parseLongJson(text) : JSON.parse(text), headers: response.headers, bytes: text.length };
}

export interface MessagePage {
  /** The oldest first. */
  readonly messages: readonly OpenCodeMessage[];
  readonly bytes: number;
}

export interface MessagePagesOptions {
  readonly atOnce?: number | undefined;
  readonly directory?: string | undefined;
  /** What each request stops with. */
  readonly signalOf?: (() => AbortSignal) | undefined;
}

/** Reads a conversation page by page, and asks for fewer messages where they are too large together. */
export class PagedMessages {
  private atOnce: number;

  constructor(
    private readonly server: OpenCodeServer,
    private readonly path: string,
    private readonly mostAtOnce = MESSAGES_AT_ONCE,
    private readonly signalOf?: (() => AbortSignal) | undefined,
  ) {
    this.atOnce = mostAtOnce;
  }

  /** `limit` is how many messages were asked for. */
  async page(query: GetOptions['query']): Promise<{ readonly answer: OpenCodeAnswer | undefined; readonly limit: number }> {
    while (true) {
      const limit = this.atOnce;
      try {
        const answer = await this.get({ ...query, limit }, limit === 1 ? undefined : PAGE_BYTES);
        this.atOnce = Math.min(limit * 2, this.mostAtOnce);
        return { answer, limit };
      } catch (err) {
        if (!(err instanceof TooLargeError) || limit === 1) throw err;
        this.atOnce = Math.ceil(limit / 4);
      }
    }
  }

  whole(query: GetOptions['query']): Promise<OpenCodeAnswer | undefined> {
    return this.get(query);
  }

  private get(query: GetOptions['query'], maxBytes?: number): Promise<OpenCodeAnswer | undefined> {
    return getFromOpenCode(this.server, this.path, { query, maxBytes, signal: this.signalOf?.() });
  }
}

/** The messages of a conversation of OpenCode 1, the newest page first. Nothing when the server does not have it. */
export async function* messagePages(
  server: OpenCodeServer,
  encodedSessionId: string,
  { atOnce, directory, signalOf }: MessagePagesOptions = {},
): AsyncGenerator<MessagePage> {
  const messages = new PagedMessages(server, `/session/${encodedSessionId}/message`, atOnce, signalOf);
  let before: string | undefined;
  while (true) {
    const { answer: page, limit } = await messages.page({ directory, before });
    if (!page) return;
    const next = page.headers.get('x-next-cursor') || undefined;
    // An older OpenCode gives no pages and does not say that it left something out.
    const isCut = !before && !next && listOf(page).length >= limit;
    const answer = isCut ? await messages.whole({ directory }) ?? page : page;
    yield { messages: listOf(answer).map(openCodeMessage), bytes: answer.bytes };
    if (!next || next === before) return;
    before = next;
  }
}

const listOf = ({ body }: OpenCodeAnswer): readonly unknown[] => (Array.isArray(body) ? body : []);
