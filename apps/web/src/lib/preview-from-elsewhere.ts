/** Lets this browser in at the address that another computer has given to one of its dev servers. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';

/** What `preview.open` answers. */
export interface OpenedPreview {
  /** The origin of its page. */
  readonly address: string;
  /** With a key in it that works once. Without the key it says whether this browser is still in. */
  readonly openPath: string;
  readonly port: number;
  readonly computer: string;
  /** The address is a name at Cloudflare, which asks for its sign-in there first. `new` was added for this preview. */
  readonly atCloudflare?: 'new' | 'known' | undefined;
  /** Where the app carries the connections to that come to its own port. */
  readonly pipe?: string | undefined;
}

/** The way there. */
export interface PreviewWay {
  /** Where the app reaches GoodVibes, or its own port on this computer. */
  readonly at: string;
  /** For a port of the app: takes what comes there to `pipe`. */
  readonly carry?: ((pipe: string) => void) | undefined;
  /** Asks at the preview in place of the browser, which can't: false when the key is no longer good. */
  readonly ask?: ((opened: OpenedPreview) => Promise<boolean>) | undefined;
}

/** Without a firewall in between an answer comes at once. One that drops the question never says so. */
const ANSWER_WITHIN_MS = 8_000;
/** The page that reports back does so before it is loaded. Another one in its place is loaded too, and reports nothing. */
export const REPORT_WITHIN_MS = 1_500;
/** The page there that only comes once Cloudflare lets this browser through. */
const HERE_PATH = '/.goodvibes/here';

export const nameOf = ({ address }: Pick<OpenedPreview, 'address'>): string => new URL(address).hostname;

export class PreviewNotReachedError extends Error {
  constructor(readonly opened: OpenedPreview, message = opened.atCloudflare ? `Nothing answers at ${nameOf(opened)}.`
    : opened.pipe !== undefined ? `${opened.computer} doesn't answer.`
      : `Port ${opened.port} of ${opened.computer} can't be reached from here.`) {
    super(message);
  }
}

/** The page where Cloudflare asks who somebody is can't be shown inside another one. */
export class CloudflareAsksError extends PreviewNotReachedError {
  readonly signInAt: string;

  constructor(opened: OpenedPreview) {
    super(opened, `Cloudflare wants you to sign in at ${nameOf(opened)} too.`);
    this.signInAt = opened.address + HERE_PATH;
  }
}

/** Where this page was let in, by the connection. A preview that is shown again needs no new key, and no passkey for it. */
const known = new WeakMap<GoodVibesClient, Map<string, OpenedPreview>>();

/** A browser that is signed in at Cloudflare gets through at another name by itself, but only with a page, not with a request. */
async function getsThrough(address: string, signal: AbortSignal): Promise<boolean> {
  const frame = document.createElement('iframe');
  const done = new AbortController();
  const end = AbortSignal.any([signal, done.signal, AbortSignal.timeout(ANSWER_WITHIN_MS)]);
  frame.hidden = true;
  frame.src = address + HERE_PATH;
  try {
    return await new Promise<boolean>((resolve) => {
      end.addEventListener('abort', () => resolve(false), { once: true });
      addEventListener('message', ({ source, data }: MessageEvent<{ readonly goodvibesPreview?: unknown } | null>) => {
        if (source === frame.contentWindow && data?.goodvibesPreview === 'here') resolve(true);
      }, { signal: end });
      frame.addEventListener('load', () => { setTimeout(resolve, REPORT_WITHIN_MS, false); });
      document.body.append(frame);
    });
  } finally {
    done.abort();
    frame.remove();
  }
}

/** Whether there is anything at the address, even if it is only Cloudflare that asks who comes. */
export const isAnswered = (address: string, signal: AbortSignal): Promise<boolean> =>
  fetch(address + HERE_PATH, { mode: 'no-cors', credentials: 'include', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_WITHIN_MS)]) })
    .then(() => true, () => false);

/**
 * Afterwards the browser has the cookie with which the page can be shown. False when the key is no longer good. `isAsking`
 * when Cloudflare has asked for the sign-in before: that is then up to the person, and a request tells when it is done.
 */
async function isLetIn(opened: OpenedPreview, isAsking: boolean, signal: AbortSignal): Promise<boolean> {
  const ask = async (): Promise<boolean | undefined> => {
    try {
      const { ok } = await fetch(opened.address + opened.openPath, {
        method: 'POST',
        credentials: 'include',
        signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_WITHIN_MS)]),
      });
      return ok;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
  };
  const isIn = await ask() ?? (opened.atCloudflare && !isAsking && await getsThrough(opened.address, signal) ? await ask() : undefined);
  signal.throwIfAborted();
  if (isIn !== undefined) return isIn;
  const isAsked = isAsking || (opened.atCloudflare !== undefined && await isAnswered(opened.address, signal));
  signal.throwIfAborted();
  throw isAsked ? new CloudflareAsksError(opened) : new PreviewNotReachedError(opened);
}

/**
 * The address the page of `server` has here. `from` is asked for a new key, which can need the passkey, and `failed` is the
 * last attempt: its key is still good, or tells at least whether the address can be reached now. When the person has pressed
 * for another attempt and still nothing answers at a name, GoodVibes looks what became of it.
 */
export async function letIn(
  client: GoodVibesClient, from: Pick<GoodVibesClient, 'call'>, server: string, { at, carry, ask }: PreviewWay,
  failed: PreviewNotReachedError | undefined, isPressed: boolean, signal: AbortSignal,
): Promise<OpenedPreview> {
  const all = known.get(client) ?? new Map<string, OpenedPreview>();
  known.set(client, all);
  const name = `${at} ${server}`;
  const before = all.get(name);
  const isAt = async (opened: OpenedPreview): Promise<boolean> => {
    if (opened.pipe !== undefined) carry?.(opened.pipe);
    return await (ask ? ask(opened) : isLetIn(opened, isAsking, signal));
  };
  let isAsking = failed instanceof CloudflareAsksError && !isPressed;
  // After GoodVibes was started again nothing listens there before it is asked.
  const isStillIn = before && await isAt(before).catch((err: unknown) => {
    signal.throwIfAborted();
    isAsking = err instanceof CloudflareAsksError;
  });
  if (before && isStillIn) return before;
  const isIn = (opened: OpenedPreview): OpenedPreview => {
    all.set(name, { ...opened, openPath: opened.openPath.split('?')[0]!, ...(opened.atCloudflare ? { atCloudflare: 'known' } : {}) });
    return opened;
  };
  let isLost = false;
  // The app may have had to take another port since.
  if (failed && (!carry || failed.opened.address === at)) {
    try {
      if (await isAt(failed.opened)) return isIn(failed.opened);
    } catch (err) {
      isLost = isPressed && failed.opened.atCloudflare !== undefined && !(err instanceof CloudflareAsksError);
      if (!isLost || signal.aborted) throw err;
    }
  }
  const opened = await from.call<OpenedPreview>('preview.open', { server, at, ...(isLost ? { isLost } : {}), ...(carry ? { isCarried: true } : {}) });
  signal.throwIfAborted();
  if (!await isAt(opened)) throw new PreviewNotReachedError(opened);
  return isIn(opened);
}

/** What a preview tells the app around it instead of its page: this browser isn't let in, or not any more. */
export function closedAt(data: unknown): string | undefined {
  const { goodvibesPreview, at } = (data ?? {}) as { readonly goodvibesPreview?: unknown; readonly at?: unknown };
  return goodvibesPreview === 'closed' && typeof at === 'string' && at.startsWith('/') ? at : undefined;
}
