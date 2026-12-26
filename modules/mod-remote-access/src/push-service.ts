/** Requests to the services that bring notifications to devices: those of the browsers, of Apple and of Firebase. */
import { firstChars } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  pinnedHttp2Request, pinnedHttpRequestAnyAddress, readBoundedTextStrict, requestUntilSilent, resolveSafePublicDestination, type DnsLookupFn,
} from '@goodvibes/sandbox';

/** How long a service keeps a notification for a device that can't be reached, and how long GoodVibes tries to hand it over. */
export const PUSH_LASTS_MS = 24 * 60 * 60_000;

const MAX_ANSWER_BYTES = 64 * 1024;
const WORDS_CHARS = 200;
/** For a service that says it got too many and not when it takes the next one. */
const TOO_MANY_WAIT_MS = 60_000;
/** Nothing came in time, too early, too many: the same request can go through later. */
const PASSING_STATUS: ReadonlySet<number> = new Set([408, 425, 429]);

/** The notification has not been taken, and the same one may go through later. */
export class PushLaterError extends Error {
  constructor(
    message: string,
    /** The service was not reached or gave no answer. */
    readonly isAway: boolean,
    /** How long the service asked to be left alone. */
    readonly waitMs?: number | undefined,
  ) {
    super(message);
  }
}

export interface PushRequestOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
  readonly stop?: AbortSignal | undefined;
  /** Asked once the address of the service is known, right before the request. */
  readonly isWanted?: (() => boolean) | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
}

/** What goes along with a notification that is tried again until it arrives. */
export interface PushDelivery extends PushRequestOptions {
  /** 32 hex digits. The service and the device know by it that it is the same one when it comes again. */
  readonly id?: string | undefined;
  /** How long the service keeps it. */
  readonly lastsMs?: number | undefined;
}

export type PushAnswer =
  | { readonly isTaken: true; readonly status: number }
  | { readonly isTaken: false; readonly status: number; readonly words?: string | undefined; readonly text: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isPassing = (status: number): boolean => status >= 500 || PASSING_STATUS.has(status);

export const lastsSeconds = ({ lastsMs = PUSH_LASTS_MS }: PushDelivery): number => Math.max(0, Math.floor(lastsMs / 1000));

function waitOf(resp: Response): number | undefined {
  const asked = resp.headers.get('retry-after')?.trim();
  if (!asked) return resp.status === 429 ? TOO_MANY_WAIT_MS : undefined;
  const ms = /^\d+$/.test(asked) ? Number(asked) * 1000 : Date.parse(asked) - Date.now();
  return ms > 0 ? ms : undefined;
}

/** The reason in the answer of a service, when there is one. */
function wordsIn(text: string): string | undefined {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return /^\s*</.test(text) ? undefined : text;
  }
  if (!isRecord(answer)) return undefined;
  const { error } = answer;
  const found = isRecord(error)
    ? [error['message'], error['status']]
    : [answer['reason'], answer['message'], answer['error_description'], error];
  return found.find((each): each is string => typeof each === 'string');
}

/**
 * Sends one request. Gives nothing back when it is no longer wanted, and throws a `PushLaterError` when the same request
 * may go through later.
 */
export async function askPushService(
  address: string,
  headers: Readonly<Record<string, string>>,
  body: string | Uint8Array,
  options: PushRequestOptions & {
    readonly reads?: ((resp: Response) => Promise<void>) | undefined;
    /** The service takes nothing else. */
    readonly isHttp2?: boolean | undefined;
  },
): Promise<PushAnswer | undefined> {
  const { stop, extraSecrets } = options;
  const { host } = new URL(address);
  const whileAsked = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (err) {
      if (stop?.aborted) throw err;
      throw new PushLaterError(err instanceof Error ? err.message : String(err), true);
    }
  };
  const { url, addresses } = await whileAsked(resolveSafePublicDestination(address, options.dnsLookupFn, { requireHttps: true, signal: stop }));
  if (options.isWanted?.() === false) return undefined;
  const send = options.requestFn ?? (options.isHttp2 ? pinnedHttp2Request : pinnedHttpRequestAnyAddress);
  const resp = await whileAsked(requestUntilSilent(
    `The notification service ${host}`,
    (signal) => send(url, addresses, { method: 'POST', headers: { ...headers }, body, signal }),
    stop,
  ));
  const { status } = resp;
  if (resp.ok) {
    if (options.reads) await whileAsked(options.reads(resp));
    else await resp.body?.cancel().catch(() => {});
    return { isTaken: true, status };
  }
  if (status >= 300 && status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`${host} leads on to another address (HTTP ${status}), and GoodVibes does not follow it.`);
  }
  const text = await readBoundedTextStrict(resp, MAX_ANSWER_BYTES, `The answer of ${host}`).catch(() => '');
  const words = redactLocalText(firstChars(wordsIn(text)?.replace(/\s+/g, ' ').trim() ?? '', WORDS_CHARS), extraSecrets) || undefined;
  if (isPassing(status)) {
    throw new PushLaterError(`${host} does not take notifications at the moment (HTTP ${status})${words ? `: ${words}` : '.'}`, false, waitOf(resp));
  }
  return { isTaken: false, status, words, text };
}

/** For a refusal that comes again at every try. */
export const whyRefused = (host: string, { status, words }: { readonly status: number; readonly words?: string | undefined }): string =>
  `${host} refused it (HTTP ${status})${words ? `: ${words}` : '.'}`;
