/**
 * A page at an address that GoodVibes doesn't answer pages at yet, such as a new name of the user's own web server. The
 * files and the events come there all the same, and every call is refused.
 */
import { hasBrowserWindow, resolveFetchImpl } from './mobile-adapter.ts';
import { newIdempotencyKey } from './rpc-error.ts';
import { shareHeaders } from './share-sign-in.ts';
import type { ClientTransportContext } from './ws-framing.ts';

const REFUSED = 'FORBIDDEN_ORIGIN';

/** What the service says when it refuses a call for the address of the page. */
export function addressRefusalIn(status: number, text: string): string | undefined {
  if (status !== 403 || !text.includes(REFUSED)) return undefined;
  try {
    const { code, message } = Object(JSON.parse(text)) as { readonly code?: unknown; readonly message?: unknown };
    return code === REFUSED && typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

/** Asks with a call that does nothing whether the address was added meanwhile. */
export async function isAnsweredNow(ctx: ClientTransportContext, signal: AbortSignal): Promise<boolean> {
  const base = ctx.resolveCurrentHttpBaseUrl();
  const token = ctx.getTokenForRoute(ctx.activeRoute);
  const id = newIdempotencyKey();
  try {
    const answer = await resolveFetchImpl(ctx.options.fetchImpl)(`${base}/api/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...shareHeaders(ctx.options, base) },
      body: JSON.stringify({ method: 'calls.follow', params: { callId: id, method: 'calls.follow', waitMs: 0 } }),
      ...(hasBrowserWindow() ? { credentials: 'include' as RequestCredentials } : {}),
      signal,
    });
    const text = await answer.text();
    return answer.ok || (answer.status < 500 && addressRefusalIn(answer.status, text) === undefined);
  } catch {
    return false;
  }
}
