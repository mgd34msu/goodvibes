/**
 * google-oauth-loopback.ts, the OAuth 2.0 authorization-code + PKCE flow used
 * by the Path B ("oauth") Google setup, driven through a local loopback
 * redirect (the Desktop app client type; see google-setup-plan.ts).
 *
 * Two of Google's own rules shape this file directly (see the header comment
 * in google-setup-plan.ts for sources): the authorization URL must carry both
 * `access_type=offline` and `prompt=consent`, or Google will not reliably
 * hand back a refresh token, without a refresh token the seven-day Testing
 * expiry (also documented there) has no automatic renewal path at all.
 *
 * Every function returns a typed result and never throws for an expected
 * failure. No token, refresh token, client secret, authorization code, or
 * PKCE verifier ever appears in a returned message, a thrown error, or a log
 * line, `redactSecretsFromMessage` is the one place that scrubs incidental
 * leakage (for example a raw network-error message that happened to echo
 * back part of a request).
 */

import { createHash, randomBytes } from 'node:crypto';
import { verifyOAuthCallbackIssuer } from '../runtime/auth/oauth-core.js';
import { cancelResponseBody, readBoundedResponseJson } from '../utils/bounded-response.js';

const AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_OAUTH_ISSUER = 'https://accounts.google.com';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

// ---------------------------------------------------------------------------
// Authorization URL
// ---------------------------------------------------------------------------

export interface AuthorizationUrlOptions {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly codeChallenge: string;
  readonly state: string;
  /**
   * The Google address this consent is meant to be granted by.
   *
   * Sent as `login_hint`, which pre-selects that account on Google's picker.
   * This is the cheapest available defense against the most expensive mistake
   * in the whole flow: approving the consent screen as a personal account by
   * reflex, which mints a perfectly valid refresh token belonging to the wrong
   * identity. Nothing then fails until a real call is made, and the error at
   * that point says nothing about accounts. See grant-diagnosis.ts.
   *
   * A hint, not a constraint, Google still lets the person switch accounts,
   * which is correct, because only they know which one they meant.
   */
  readonly loginHint?: string;
}

/**
 * Builds the Google authorization URL for the loopback flow. Always includes
 * `access_type=offline` and `prompt=consent`, both are required for Google
 * to reliably issue a refresh token on this and every later authorization.
 */
export function buildAuthorizationUrl(options: AuthorizationUrlOptions): string {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.searchParams.set('client_id', options.clientId);
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', options.scopes.join(' '));
  url.searchParams.set('code_challenge', options.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', options.state);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  const hint = options.loginHint?.trim();
  if (hint !== undefined && hint.length > 0) {
    url.searchParams.set('login_hint', hint);
  }
  return url.toString();
}

// ---------------------------------------------------------------------------
// PKCE
// ---------------------------------------------------------------------------

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
}

/** Generates an RFC 7636 S256 code-verifier/code-challenge pair. */
export function generatePkcePair(): PkcePair {
  const codeVerifier = base64UrlEncode(randomBytes(32));
  const codeChallenge = base64UrlEncode(createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/(?<!=)=+$/, '');
}

// ---------------------------------------------------------------------------
// Loopback listener
// ---------------------------------------------------------------------------

export interface StartLoopbackListenerOptions {
  /**
   * The `state` value this run generated. A redirect whose `state` does not
   * match is rejected rather than accepted, this is the CSRF defense for the
   * flow and it is enforced here, at the point the redirect is received.
   */
  readonly expectedState: string;
  /** Ephemeral port when omitted (0 asks the OS to pick a free one). */
  readonly port?: number;
  /** Defaults to 127.0.0.1; loopback flows must never bind a public interface. */
  readonly host?: string;
}

export interface LoopbackCodeResult {
  readonly code: string;
  readonly state: string;
  readonly iss?: string | undefined;
  /**
   * Answers the browser tab that delivered the code, once the exchange and
   * save have an outcome: the success page only when the credential was
   * stored, otherwise the error page with the reason. A listener whose page
   * was already sent ignores it.
   */
  readonly respond?: ((outcome: LoopbackPageOutcome) => void) | undefined;
}

/** What the browser tab is told at the end of a consent. */
export type LoopbackPageOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/** The page for an outcome: `renderLoopbackSuccessPage` or `renderLoopbackErrorPage`. */
export function renderLoopbackOutcomePage(outcome: LoopbackPageOutcome): { readonly status: 200 | 500; readonly body: string } {
  return outcome.ok
    ? { status: 200, body: renderLoopbackSuccessPage() }
    : { status: 500, body: renderLoopbackErrorPage(outcome.message) };
}

/**
 * The page a code redirect gets when the app has not answered within the
 * listener's wait: the code arrived, and the app says whether it finished.
 */
export function renderLoopbackPendingPage(): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Finishing</title></head>
<body style="font-family: system-ui, sans-serif; text-align: center; padding: 4rem 1rem;">
<h1>Google answered</h1>
<p>The app is still finishing the connection. Return to it to see whether it completed.</p>
</body></html>`;
}

export interface LoopbackListener {
  readonly redirectUri: string;
  /** Resolves with the captured code, or rejects on error/mismatch/timeout. */
  waitForCode(timeoutMs: number): Promise<LoopbackCodeResult>;
  close(): void;
}

/**
 * How a product opens the local redirect target.
 *
 * Binding a port is real machine I/O, so it is injected rather than performed
 * here: a test hands back a listener whose `waitForCode` resolves from a
 * fixture, and the whole consent exchange runs with no socket. The shipped
 * bun/node implementation is `startLoopbackListener` in this module's `node`
 * entry, and it is the only place a port is actually bound.
 */
export type GoogleLoopbackListenerFactory = (options: StartLoopbackListenerOptions) => LoopbackListener;

/**
 * The page bodies the redirect target answers with.
 *
 * They live here, beside the flow, rather than in the node adapter: what the
 * person sees in the browser tab at the end of a consent is part of the
 * product's behaviour, and every implementation of the listener should show
 * the same two pages.
 */
export function renderLoopbackSuccessPage(): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Connected</title></head>
<body style="font-family: system-ui, sans-serif; text-align: center; padding: 4rem 1rem;">
<h1>You're connected</h1>
<p>You can close this tab; the agent is connected.</p>
</body></html>`;
}

/** See `renderLoopbackSuccessPage`. `message` is escaped before it is embedded. */
export function renderLoopbackErrorPage(message: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Could not connect</title></head>
<body style="font-family: system-ui, sans-serif; text-align: center; padding: 4rem 1rem;">
<h1>Could not connect</h1>
<p>${escapeHtml(message)}</p>
</body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Classifies one redirect hit on the loopback listener.
 *
 * Pulled out of the listener so the decision, is this the redirect we
 * generated, does it carry a code, did Google report an error, is testable
 * without binding a port, and so every listener implementation makes the same
 * decision. The `state` check is the CSRF defense for this flow: a redirect
 * whose `state` does not match the value this run generated is rejected, never
 * accepted and never searched for a better answer.
 */
export type LoopbackRedirectOutcome =
  /** `body` is the success page; a listener sends it only once the exchange and save succeeded (`respond`). */
  | { readonly kind: 'code'; readonly result: LoopbackCodeResult; readonly body: string; readonly status: 200 }
  | {
      readonly kind: 'error';
      readonly error: Error;
      readonly body: string;
      readonly status: 400;
      /**
       * True when the redirect carried this run's `state`, so the failure is
       * Google's real answer and ends the wait. False for any other hit on
       * the port (a probe, a prefetch, a page the person has open): it is
       * answered with the error page and the wait carries on.
       */
      readonly settlesWait: boolean;
    };

export function classifyLoopbackRedirect(
  requestUrl: string,
  expectedState: string,
): LoopbackRedirectOutcome {
  if (expectedState.trim().length === 0) {
    return {
      kind: 'error',
      error: new Error('No valid expected OAuth state was configured for this sign-in run.'),
      body: renderLoopbackErrorPage('This sign-in request has no valid state to verify. Please try again.'),
      status: 400,
      settlesWait: false,
    };
  }
  const url = new URL(requestUrl);
  const errorParam = url.searchParams.get('error');
  const stateValues = url.searchParams.getAll('state');
  const codeValues = url.searchParams.getAll('code');
  const issValues = url.searchParams.getAll('iss');

  const stateMatches = stateValues.length === 1 && stateValues[0] === expectedState;
  if (issValues.length > 1) {
    return {
      kind: 'error',
      error: new Error('OAuth callback included multiple "iss" parameters (RFC 9207).'),
      body: renderLoopbackErrorPage('The sign-in response included duplicate issuer parameters. Please try again.'),
      status: 400,
      settlesWait: stateMatches,
    };
  }
  const issParam = issValues.length === 1 ? issValues[0]! : null;
  if (issParam !== null) {
    const issVerdict = verifyOAuthCallbackIssuer({
      callbackIss: issParam,
      expectedIssuer: GOOGLE_OAUTH_ISSUER,
      requireIssuer: true,
    });
    if (!issVerdict.ok) {
      return {
        kind: 'error',
        error: new Error(issVerdict.reason),
        body: renderLoopbackErrorPage('The sign-in response came from an unexpected issuer. Please try again.'),
        status: 400,
        settlesWait: stateMatches,
      };
    }
  }
  if (errorParam) {
    return {
      kind: 'error',
      error: new Error(`Google returned an authorization error: ${errorParam}`),
      body: renderLoopbackErrorPage(`Google reported: ${errorParam}. You can close this tab and try again.`),
      status: 400,
      settlesWait: stateMatches,
    };
  }
  if (stateValues.length > 1) {
    return {
      kind: 'error',
      error: new Error('OAuth callback included multiple "state" parameters.'),
      body: renderLoopbackErrorPage('The sign-in response included duplicate state parameters. Please try again.'),
      status: 400,
      settlesWait: false,
    };
  }
  if (!stateMatches) {
    return {
      kind: 'error',
      error: new Error('The redirect state parameter did not match the value this run generated.'),
      body: renderLoopbackErrorPage('This sign-in link does not match the request that started it. Please try again.'),
      status: 400,
      settlesWait: false,
    };
  }
  if (codeValues.length > 1) {
    return {
      kind: 'error',
      error: new Error('OAuth callback included multiple "code" parameters.'),
      body: renderLoopbackErrorPage('The sign-in response included duplicate authorization code parameters. Please try again.'),
      status: 400,
      settlesWait: true,
    };
  }
  const codeParam = codeValues.length === 1 ? codeValues[0]! : '';
  if (codeParam.trim().length === 0) {
    return {
      kind: 'error',
      error: new Error('Google redirected with no authorization code.'),
      body: renderLoopbackErrorPage('No authorization code was returned. Please try again.'),
      status: 400,
      settlesWait: true,
    };
  }
  const requiredIssVerdict = verifyOAuthCallbackIssuer({
    callbackIss: issParam,
    expectedIssuer: GOOGLE_OAUTH_ISSUER,
    requireIssuer: true,
  });
  if (!requiredIssVerdict.ok) {
    return {
      kind: 'error',
      error: new Error(requiredIssVerdict.reason),
      body: renderLoopbackErrorPage('The sign-in response did not carry the expected Google issuer. Please try again.'),
      status: 400,
      settlesWait: true,
    };
  }
  return {
    kind: 'code',
    result: { code: codeParam, state: stateValues[0]!, ...(issParam !== null ? { iss: issParam } : {}) },
    body: renderLoopbackSuccessPage(),
    status: 200,
  };
}

// ---------------------------------------------------------------------------
// Token exchange
// ---------------------------------------------------------------------------

/** The narrow fetch surface the token calls need, injected so they are testable. */
export interface GoogleFetchPort {
  fetch(url: string, init: RequestInit): Promise<Response>;
}

export interface TokenResponseOk {
  readonly ok: true;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresInSeconds: number;
  readonly scope: string;
  readonly tokenType: string;
}
export interface TokenResponseFailed {
  readonly reason?: 'invalid-grant';
  readonly ok: false;
  readonly problem: string;
  readonly fix: string;
}
export type TokenResponse = TokenResponseOk | TokenResponseFailed;

export interface ExchangeCodeOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
}

/** Exchanges an authorization code (+ PKCE verifier) for tokens. */
export async function exchangeCodeForTokens(
  options: ExchangeCodeOptions,
  fetchPort: GoogleFetchPort,
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    client_id: options.clientId,
    client_secret: options.clientSecret,
    code: options.code,
    code_verifier: options.codeVerifier,
    redirect_uri: options.redirectUri,
    grant_type: 'authorization_code',
  });
  return postToken(fetchPort, body, [options.clientSecret, options.code, options.codeVerifier]);
}

export interface RefreshTokenOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
  /** Ends the request early (the caller is shutting down); answered as not completed. */
  readonly signal?: AbortSignal | undefined;
}

/** Exchanges a refresh token for a fresh access token. */
export async function refreshAccessToken(
  options: RefreshTokenOptions,
  fetchPort: GoogleFetchPort,
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    client_id: options.clientId,
    refresh_token: options.refreshToken,
    grant_type: 'refresh_token',
  });
  // A Desktop-app client signed in with PKCE alone has no secret to send.
  if (options.clientSecret.length > 0) body.set('client_secret', options.clientSecret);
  return postToken(fetchPort, body, [options.clientSecret, options.refreshToken], options.signal);
}

/** A token request that has not answered in this long has failed, not stalled forever. */
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

async function postToken(
  fetchPort: GoogleFetchPort,
  body: URLSearchParams,
  secretsToRedact: readonly string[],
  cancel?: AbortSignal,
): Promise<TokenResponse> {
  const timeout = AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  const timedOut = (): TokenResponse => cancel?.aborted ? {
    ok: false,
    problem: 'The token request was stopped before Google answered (the program is shutting down).',
    fix: 'Nothing to do; the credential is checked again at the next start.',
  } : {
    ok: false,
    problem: `The token endpoint did not answer within ${TOKEN_REQUEST_TIMEOUT_MS / 1000} seconds.`,
    fix: 'Check network access to oauth2.googleapis.com and try again.',
  };
  let response: Response;
  try {
    response = await fetchPort.fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal,
    });
  } catch (error) {
    if (signal.aborted) return timedOut();
    return {
      ok: false,
      problem: `The token request could not be sent: ${redactSecretsFromMessage(describeError(error), secretsToRedact)}`,
      fix: 'Check network access to oauth2.googleapis.com and try again.',
    };
  }

  let payload: unknown;
  try {
    payload = await readBoundedResponseJson(response, 1024 * 1024, 'Google OAuth token');
  } catch {
    await cancelResponseBody(response);
    if (signal.aborted) return timedOut();
    return {
      ok: false,
      problem: 'Google did not return a parseable JSON response from the token endpoint.',
      fix: 'Try the sign-in again; if it keeps happening, check the client id and secret are correct.',
    };
  }

  if (!response.ok) {
    const errorField = isRecord(payload) && typeof payload['error'] === 'string' ? payload['error'] : 'unknown_error';
    const errorDescription =
      isRecord(payload) && typeof payload['error_description'] === 'string' ? payload['error_description'] : '';
    return {
      ok: false,
      ...(errorField === 'invalid_grant' ? { reason: 'invalid-grant' as const } : {}),
      problem: redactSecretsFromMessage(
        `Google rejected the token request (${errorField}).${errorDescription ? ` ${errorDescription}` : ''}`,
        secretsToRedact,
      ),
      fix:
        errorField === 'invalid_grant'
          ? 'The authorization code or refresh token is no longer valid, start the sign-in flow again.'
          : 'Check the client id and client secret are correct and try again.',
    };
  }

  if (!isRecord(payload) || typeof payload['access_token'] !== 'string' || typeof payload['expires_in'] !== 'number') {
    return {
      ok: false,
      problem: 'The token response from Google was missing required fields.',
      fix: 'Try the sign-in again; if it keeps happening this may reflect a change in Google\'s token response shape.',
    };
  }

  const refreshTokenValue = typeof payload['refresh_token'] === 'string' ? payload['refresh_token'] : undefined;
  const scope = typeof payload['scope'] === 'string' ? payload['scope'] : '';
  const tokenType = typeof payload['token_type'] === 'string' ? payload['token_type'] : 'Bearer';

  return {
    ok: true,
    accessToken: payload['access_token'],
    ...(refreshTokenValue ? { refreshToken: refreshTokenValue } : {}),
    expiresInSeconds: payload['expires_in'],
    scope,
    tokenType,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/**
 * Scrubs any of `secrets` out of `message`, replacing each occurrence with
 * `[redacted]`. Used as a last line of defense on incidental strings (for
 * example a network-error message) that might otherwise echo a secret value
 * back into a returned problem string or a log line. Ignores blank or very
 * short candidate values so it never redacts on an empty string.
 */
export function redactSecretsFromMessage(message: string, secrets: readonly (string | undefined)[]): string {
  let redacted = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && redacted.includes(secret)) {
      redacted = redacted.split(secret).join('[redacted]');
    }
  }
  return redacted;
}
