/** Lets this browser in at the address that another computer has given to one of its dev servers. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';

/** What `preview.open` answers. */
interface OpenedPreview {
  /** The origin of its page. */
  readonly address: string;
  /** With a key in it that works once. Without the key it says whether this browser is still in. */
  readonly openPath: string;
  readonly port: number;
  readonly computer: string;
}

/** Without a firewall in between an answer comes at once. One that drops the question never says so. */
const ANSWER_WITHIN_MS = 8_000;

export class PreviewNotReachedError extends Error {
  constructor(readonly opened: OpenedPreview) {
    super(`Port ${opened.port} of ${opened.computer} can't be reached from here.`);
  }
}

/** Where this page was let in, by the connection. A preview that is shown again needs no new key, and no passkey for it. */
const known = new WeakMap<GoodVibesClient, Map<string, OpenedPreview>>();

/** Afterwards the browser has the cookie with which the page can be shown. False when the key is no longer good. */
async function isLetIn(opened: OpenedPreview, signal: AbortSignal): Promise<boolean> {
  try {
    const { ok } = await fetch(opened.address + opened.openPath, {
      method: 'POST',
      credentials: 'include',
      signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_WITHIN_MS)]),
    });
    return ok;
  } catch {
    signal.throwIfAborted();
    throw new PreviewNotReachedError(opened);
  }
}

/**
 * The address the page of `server` has here. `from` is asked for a new key, which can need the passkey, and `failed` is the
 * last attempt: its key is still good, or tells at least whether the port can be reached now.
 */
export async function letIn(
  client: GoodVibesClient, from: Pick<GoodVibesClient, 'call'>, server: string, at: string, failed: PreviewNotReachedError | undefined, signal: AbortSignal,
): Promise<string> {
  const all = known.get(client) ?? new Map<string, OpenedPreview>();
  known.set(client, all);
  const name = `${at} ${server}`;
  const before = all.get(name);
  // After GoodVibes was started again nothing listens there before it is asked.
  if (before && await isLetIn(before, signal).catch(() => signal.throwIfAborted())) return before.address;
  const isIn = (opened: OpenedPreview): string => {
    all.set(name, { ...opened, openPath: opened.openPath.split('?')[0]! });
    return opened.address;
  };
  if (failed && await isLetIn(failed.opened, signal)) return isIn(failed.opened);
  const opened = await from.call<OpenedPreview>('preview.open', { server, at });
  signal.throwIfAborted();
  if (!await isLetIn(opened, signal)) throw new PreviewNotReachedError(opened);
  return isIn(opened);
}

/** What a preview tells the app around it instead of its page: this browser isn't let in, or not any more. */
export function closedAt(data: unknown): string | undefined {
  const { goodvibesPreview, at } = (data ?? {}) as { readonly goodvibesPreview?: unknown; readonly at?: unknown };
  return goodvibesPreview === 'closed' && typeof at === 'string' && at.startsWith('/') ? at : undefined;
}
