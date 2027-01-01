/** Lets a page in that was opened with a share link. Loaded by such a page. */
import { getAppBasePath } from './desktop-bridge.ts';
import { OPENS_LATER, type ShareLinkToOpen } from './share-link-state.ts';

const LOOK_AGAIN_MS = 1_000;

export interface ShareRedeemSuccess {
  readonly ok: true;
  readonly shareId: string;
  readonly role: string;
  readonly sessionId: string;
  readonly roomId?: string | undefined;
  readonly expiresAt?: number | undefined;
}

export type ShareLinkAnswer =
  | ShareRedeemSuccess
  | { readonly ok: false; readonly needsPasscode?: boolean | undefined; readonly message: string };

/** `askAgainInMs`: this says nothing about the link, as GoodVibes wasn't reached or takes no more tries for now. */
export type ShareRedeemOutcome =
  | ShareLinkAnswer
  | { readonly ok: false; readonly needsPasscode?: undefined; readonly askAgainInMs: number; readonly message: string };

const notReached: ShareRedeemOutcome = { ok: false, askAgainInMs: LOOK_AGAIN_MS, message: OPENS_LATER };

/**
 * Redeem a guest share link token against same-origin `POST /api/share/redeem` (JSON body only,
 * `credentials: 'include'` so the scoped `HttpOnly` `gv_session` guest cookie is persisted).
 */
export async function redeemShareToken(
  token: string,
  opts?: {
    readonly openingId?: string | undefined;
    readonly passcode?: string | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly fetchImpl?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
  },
): Promise<ShareRedeemOutcome> {
  const fetcher = opts?.fetchImpl ?? fetch;
  let resp: Response;
  try {
    resp = await fetcher(`${getAppBasePath()}/api/share/redeem`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, openingId: opts?.openingId, passcode: opts?.passcode, includeTicket: true }),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
  } catch {
    return notReached;
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await resp.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON response
  }
  if (resp.ok && body['ok'] === true && typeof body['sessionId'] === 'string' && body['sessionId'].trim()) {
    return {
      ok: true,
      shareId: typeof body['shareId'] === 'string' ? body['shareId'] : '',
      role: typeof body['role'] === 'string' ? body['role'] : 'view',
      sessionId: body['sessionId'].trim(),
      ...(typeof body['roomId'] === 'string' && body['roomId'].trim() ? { roomId: body['roomId'].trim() } : {}),
      ...(typeof body['expiresAt'] === 'number' && Number.isFinite(body['expiresAt']) ? { expiresAt: body['expiresAt'] } : {}),
    };
  }
  // While it starts, it says so with 503. Something before it that doesn't reach it has the numbers from 502, and a network
  // that wants a sign-in first answers with a page of its own.
  if (resp.ok || resp.status >= 502) return notReached;
  if (resp.status === 429) {
    return {
      ok: false,
      askAgainInMs: Number(resp.headers.get('retry-after')) * 1_000 || LOOK_AGAIN_MS,
      message: 'There were too many tries just now. This link opens by itself in a moment.',
    };
  }
  const code = body['code'];
  const reason = body['reason'];
  if (
    resp.status === 403
    && (code === 'SHARE_PASSCODE_REQUIRED' || code === 'SHARE_INVALID_PASSCODE' || reason === 'passcode_required' || reason === 'invalid_passcode')
  ) {
    return {
      ok: false,
      needsPasscode: true,
      message: code === 'SHARE_INVALID_PASSCODE' || reason === 'invalid_passcode'
        ? 'That passcode is wrong. Try again.'
        : 'This chat was shared with a passcode.',
    };
  }
  return {
    ok: false,
    message: typeof body['message'] === 'string' && body['message'].trim()
      ? body['message'].trim()
      : `The link could not be opened (HTTP ${resp.status}).`,
  };
}

/**
 * Asks until GoodVibes has said what becomes of the link. `onWait` hears why that takes longer. The answer is undefined once
 * nobody waits for it any more.
 */
export async function openShareLink(
  { token, openingId }: ShareLinkToOpen,
  passcode: string | undefined,
  signal: AbortSignal,
  onWait: (why: string) => void,
): Promise<ShareLinkAnswer | undefined> {
  for (;;) {
    const outcome = await redeemShareToken(token, { openingId, passcode, signal });
    if (signal.aborted) return undefined;
    if (!('askAgainInMs' in outcome)) return outcome;
    onWait(outcome.message);
    await new Promise((resolve) => { setTimeout(resolve, outcome.askAgainInMs); });
    if (signal.aborted) return undefined;
  }
}
