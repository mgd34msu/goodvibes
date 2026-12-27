/** Lets a page in that was opened with a share link. Loaded by such a page. */
import { getAppBasePath } from './desktop-bridge.ts';

export interface ShareRedeemSuccess {
  readonly ok: true;
  readonly shareId: string;
  readonly role: string;
  readonly sessionId: string;
  readonly roomId?: string | undefined;
  readonly expiresAt?: number | undefined;
}

export type ShareRedeemOutcome =
  | ShareRedeemSuccess
  | { readonly ok: false; readonly needsPasscode: true; readonly message: string }
  | { readonly ok: false; readonly needsPasscode?: false | undefined; readonly message: string; readonly code?: string | undefined };

/**
 * Redeem a guest share link token against same-origin `POST /api/share/redeem` (JSON body only,
 * `credentials: 'include'` so the scoped `HttpOnly` `gv_session` guest cookie is persisted).
 */
export async function redeemShareToken(
  token: string,
  opts?: {
    readonly passcode?: string | undefined;
    readonly apiBaseUrl?: string | undefined;
    readonly fetchImpl?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
  },
): Promise<ShareRedeemOutcome> {
  const fetcher = opts?.fetchImpl ?? fetch;
  const base = opts?.apiBaseUrl ? opts.apiBaseUrl.replace(/\/+$/, '') : getAppBasePath();
  const url = `${base}/api/share/redeem`;
  let resp: Response;
  try {
    resp = await fetcher(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        ...(opts?.passcode !== undefined ? { passcode: opts.passcode } : {}),
        includeTicket: true,
      }),
    });
  } catch (err) {
    return {
      ok: false,
      message: `The link could not be opened: ${err instanceof Error ? err.message : String(err)}`,
    };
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
  const code = typeof body['code'] === 'string' ? body['code'] : undefined;
  const reason = typeof body['reason'] === 'string' ? body['reason'] : undefined;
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
  const serverMessage = typeof body['message'] === 'string' && body['message'].trim()
    ? body['message'].trim()
    : `The link could not be opened (HTTP ${resp.status}).`;
  return {
    ok: false,
    message: serverMessage,
    ...(code ? { code } : {}),
  };
}
