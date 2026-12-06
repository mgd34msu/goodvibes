/**
 * Registering an OAuth client the owner just handed over, and the one consent
 * exchange every caller uses.
 *
 * ── One exchange, two ways to wait ─────────────────────────────────────────
 *
 * The consent is split in two. `beginGoogleConsent` binds the listener,
 * builds the URL and returns immediately; the exchange finishes on the
 * `completed` promise whenever the person actually approves. A conversational
 * turn hands back the link and answers now; the setup flow's authorize step,
 * which a person is watching, awaits `completed`. Both get the same wait, the
 * same state check and the same handling of a missing refresh token. Native
 * user flows store the refresh token when consent completes. Registered model
 * flows receive it privately and require a freshly admitted storage action.
 *
 * ── The rule about the secret ─────────────────────────────────────────────
 *
 * A client secret arrives here because the owner pasted it into a conversation.
 * It goes into the encrypted store and it is never returned, never echoed and
 * never put in a detail line. `storeClientCredentials` hands back the client id's
 * last few characters and nothing else, which is enough for a person to confirm
 * the right client was registered and useless to anyone reading the transcript
 * later. Google shows the full secret exactly once, at creation, so the value
 * arriving here is often the only copy, losing it means making a new client,
 * and echoing it means it lives in a log.
 */

import type { GoogleClientCredentials } from './client-intake.js';
import {
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  generatePkcePair,
  type GoogleFetchPort,
  type GoogleLoopbackListenerFactory,
  type LoopbackCodeResult,
} from './oauth-loopback.js';
import { safeConfigString } from './config-access.js';
import { secretReferenceFor } from '../config/plaintext-credential-sweep.js';
import { GOOGLE_CONFIG_KEYS, GOOGLE_SECRET_KEYS, OAUTH_SCOPES } from './setup-plan.js';
import type { GoogleConfigPort, GoogleSecretPort } from './types.js';
import { assertDeliveryCurrent, type DeliveryLifetime } from '../utils/delivery-lifetime.js';

/** How long the listener waits for the person before giving up. */
export const CONSENT_WAIT_MS = 600_000;

/**
 * How much of a client id is safe to show back.
 *
 * The tail rather than the head: a Google client id begins with a long numeric
 * project fragment that is identical across every client in one project, so the
 * first characters distinguish nothing. Client ids are not secrets (RFC 8252
 * says so plainly), but showing the whole thing back adds noise to a reply
 * whose job is to confirm, so the tail is the useful part.
 */
const CLIENT_ID_TAIL_CHARS = 12;

/** Safe-to-display confirmation that a client was registered. Carries no secret. */
export interface GoogleClientRegistration {
  readonly ok: true;
  /** The last characters of the client id. Never the secret, in any form. */
  readonly clientIdTail: string;
  /**
   * True when a different client was registered over a connected one: the old
   * refresh token belonged to the old client and cannot work with the new one,
   * so it was cleared and a new consent is needed.
   */
  readonly consentRequired?: true;
}

export interface GoogleClientRegistrationFailed {
  readonly ok: false;
  readonly problem: string;
  readonly fix: string;
}

export type GoogleClientRegistrationResult = GoogleClientRegistration | GoogleClientRegistrationFailed;

/** The tail of a client id, for a confirmation line. */
export function clientIdTail(clientId: string): string {
  const trimmed = clientId.trim();
  return trimmed.length <= CLIENT_ID_TAIL_CHARS ? trimmed : `...${trimmed.slice(-CLIENT_ID_TAIL_CHARS)}`;
}

/**
 * The config half of a stored client: its id, and the reference to the secret
 * in the encrypted store. The agent tool's admitted settings plan writes these
 * same entries, so both routes leave the same configuration.
 */
export function googleClientConfigEntries(clientId: string): readonly {
  readonly key: typeof GOOGLE_CONFIG_KEYS.oauthClientId | typeof GOOGLE_CONFIG_KEYS.oauthClientSecretRef;
  readonly value: string;
}[] {
  return [
    { key: GOOGLE_CONFIG_KEYS.oauthClientId, value: clientId },
    { key: GOOGLE_CONFIG_KEYS.oauthClientSecretRef, value: secretReferenceFor(GOOGLE_SECRET_KEYS.oauthClientSecret) },
  ];
}

/**
 * The one way a Google OAuth client is stored, for every route that hands one
 * over (typed values, a client JSON, the console walkthrough): config half,
 * secret half, safe confirmation.
 */
export async function storeClientCredentials(
  deps: { readonly config: GoogleConfigPort; readonly secrets: GoogleSecretPort },
  credentials: GoogleClientCredentials,
): Promise<GoogleClientRegistration> {
  const previousClientId = safeConfigString(deps.config, GOOGLE_CONFIG_KEYS.oauthClientId);
  // A refresh token is tied to the client that requested it. Left in place
  // beside a different client it would be paired with it, fail with
  // `invalid_grant` on first use, and the status would still say connected.
  // It is cleared BEFORE the new client is recorded: if the clear fails, the
  // old client and its token stay as they were, and the same registration
  // repeated sees the old client again and clears it then.
  let consentRequired = false;
  if (previousClientId !== null && previousClientId !== credentials.clientId) {
    const staleToken = await deps.secrets.get(GOOGLE_SECRET_KEYS.oauthRefreshToken);
    if (typeof staleToken === 'string' && staleToken.trim().length > 0) {
      if (typeof deps.secrets.delete === 'function') await deps.secrets.delete(GOOGLE_SECRET_KEYS.oauthRefreshToken);
      else await deps.secrets.set(GOOGLE_SECRET_KEYS.oauthRefreshToken, '');
      consentRequired = true;
    }
  }
  // The secret before the config: if the store refuses it, the configured
  // client id is untouched, instead of an id whose secret belongs to another client.
  await deps.secrets.set(GOOGLE_SECRET_KEYS.oauthClientSecret, credentials.clientSecret);
  for (const entry of googleClientConfigEntries(credentials.clientId)) deps.config.set(entry.key, entry.value);
  return { ok: true, clientIdTail: clientIdTail(credentials.clientId), ...(consentRequired ? { consentRequired: true as const } : {}) };
}

/** How the consent ended. Safe to display; never carries a token. */
export interface GoogleConsentCompletion {
  readonly ok: boolean;
  readonly detail: string;
  readonly problem?: string;
  readonly fix?: string;
  /**
   * Why it did not complete: the person did not finish in time or Google sent
   * no code (`not-completed`), Google refused the code (`refused`), Google
   * returned no refresh token (`no-refresh-token`), or the run stopped or its
   * storage failed (`stopped`).
   */
  readonly reason?: 'not-completed' | 'refused' | 'no-refresh-token' | 'stopped';
  /** The error that stopped it, for a caller that must keep unwinding. Never displayed. */
  readonly cause?: unknown;
}

export interface GoogleConsentSession {
  /** The link to hand the person. This is the one action the flow asks of them. */
  readonly consentUrl: string;
  /**
   * Resolves when the person approves, or when the wait ends without them.
   *
   * Never rejects: a consent nobody completed is an ordinary outcome, not a
   * fault, and a rejected promise nobody awaited would surface as an unhandled
   * rejection in whatever process happened to be running.
   */
  readonly completed: Promise<GoogleConsentCompletion>;
  /** Release the port without waiting. Safe to call more than once. */
  cancel(): void;
}

export interface BeginGoogleConsentDeps extends DeliveryLifetime {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly config: GoogleConfigPort;
  readonly secrets: GoogleSecretPort;
  readonly loopback: GoogleLoopbackListenerFactory;
  readonly fetchPort: GoogleFetchPort;
  /** The account to preselect on the consent screen, when anything knows it. */
  readonly loginHint?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** Injected so the CSRF token is deterministic in tests. */
  readonly generateState?: (() => string) | undefined;
  /** Registered model flows hold the token privately for a freshly admitted storage action. */
  readonly receiveRefreshToken?: ((value: string) => Promise<void> | void) | undefined;
}

function randomState(): string {
  // Web Crypto rather than node:crypto: this module is imported by surfaces
  // that run outside node, and a bare `randomBytes` import would break them.
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/(?<!=)=+$/, '');
}

/**
 * Start a consent and return its link straight away.
 *
 * The caller gets the URL synchronously and can answer with it in the same
 * reply. Everything after the person clicks, the redirect, the state check,
 * the code exchange, storing the refresh token, happens on `completed`.
 */
export function beginGoogleConsent(deps: BeginGoogleConsentDeps): GoogleConsentSession {
  assertDeliveryCurrent(deps);
  const pkce = generatePkcePair();
  // This run's CSRF token: the listener rejects any redirect not carrying it.
  const state = (deps.generateState ?? randomState)();
  const listener = deps.loopback({ expectedState: state });

  const consentUrl = buildAuthorizationUrl({
    clientId: deps.clientId,
    redirectUri: listener.redirectUri,
    // Every scope the platform's Google features need, in ONE consent, the
    // same list the setup flow uses, for the same reason.
    scopes: OAUTH_SCOPES,
    codeChallenge: pkce.codeChallenge,
    state,
    ...(deps.loginHint === undefined ? {} : { loginHint: deps.loginHint }),
  });

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    listener.close();
    deps.signal?.removeEventListener('abort', close);
  };
  deps.signal?.addEventListener('abort', close, { once: true });
  if (deps.signal?.aborted) close();
  const assertCurrent = () => {
    if (closed) throw new Error('Google consent stopped.');
    assertDeliveryCurrent(deps);
  };

  let received: LoopbackCodeResult | undefined;
  const run = async (): Promise<GoogleConsentCompletion> => {
    try {
      let code: string;
      try {
        assertCurrent();
        received = await listener.waitForCode(deps.timeoutMs ?? CONSENT_WAIT_MS);
        assertCurrent();
        code = received.code;
      } catch (error) {
        return {
          ok: false,
          reason: 'not-completed',
          cause: error,
          detail: 'The Google consent was not completed.',
          problem: 'No authorization code came back before consent stopped.',
          fix: 'Ask for a new consent link and approve it.',
        };
      }

      const tokens = await exchangeCodeForTokens(
        {
          clientId: deps.clientId,
          clientSecret: deps.clientSecret,
          code,
          codeVerifier: pkce.codeVerifier,
          redirectUri: listener.redirectUri,
        },
        { fetch: async (url, init) => {
          assertCurrent();
          const { signal: requestSignal, ...requestInit } = init;
          const signal = deps.signal ? (requestSignal ? AbortSignal.any([deps.signal, requestSignal]) : deps.signal) : requestSignal;
          const response = await deps.fetchPort.fetch(url, { ...requestInit, ...(signal === undefined ? {} : { signal }) });
          assertCurrent();
          return response;
        } },
      );
      assertCurrent();
      if (!tokens.ok) {
        return { ok: false, reason: 'refused', detail: 'Google refused the authorization code.', problem: tokens.problem, fix: tokens.fix };
      }
      // Google issues a refresh token only on a fresh consent. Without one
      // there is nothing durable to keep, so this is reported rather than
      // recorded as a success.
      if (tokens.refreshToken === undefined) {
        return {
          ok: false,
          reason: 'no-refresh-token',
          detail: 'Google returned no refresh token.',
          problem: 'Google issues a refresh token only on a fresh consent, and this authorization reused an existing grant.',
          fix: 'Remove the app at https://myaccount.google.com/permissions, then approve a new consent link.',
        };
      }

      assertCurrent();
      if (deps.receiveRefreshToken) await deps.receiveRefreshToken(tokens.refreshToken);
      else await deps.secrets.set(GOOGLE_SECRET_KEYS.oauthRefreshToken, tokens.refreshToken);
      assertCurrent();
      if (deps.receiveRefreshToken) return { ok: true, detail: 'Google approved. The credential is awaiting its admitted storage action.' };
      return { ok: true, detail: 'Google approved. The credential is in the encrypted store.' };
    } catch (error) {
      return { ok: false, reason: 'stopped', cause: error, detail: 'The Google consent stopped before completion.', problem: 'The authorization owner changed or its storage was unavailable.', fix: 'Start a new connection with the current client.' };
    }
  };
  const completed: Promise<GoogleConsentCompletion> = (async () => {
    try {
      const result = await run();
      // The browser tab is answered only now: "connected" after the exchange and save, otherwise why not.
      received?.respond?.(result.ok
        ? { ok: true }
        : { ok: false, message: [result.detail, result.problem, result.fix].filter((part) => part !== undefined && part.length > 0).join(' ') });
      return result;
    } finally {
      close();
    }
  })();

  return { consentUrl, completed, cancel: close };
}
