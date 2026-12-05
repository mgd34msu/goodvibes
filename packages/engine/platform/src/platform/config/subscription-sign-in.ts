/**
 * subscription-sign-in.ts, a subscription sign-in (a provider reached through
 * a link the person opens), the one code path the terminal's `/provider
 * sign-in` and the daemon's `providers.subscription.signIn.*` methods share.
 *
 * Begin: the authorization address, and, when the provider returns to a local
 * address and the person is on this machine, a listener that finishes the
 * sign-in on its own when the browser comes back. Finish: a pasted code or
 * redirect address. The tokens go to the subscription store (the secret
 * store) and are never returned or logged: the result names the provider,
 * the token type and when it ends.
 */
import { timingSafeEqual } from 'node:crypto';
import { createOAuthLocalListener } from './oauth-local-listener.js';
import { getSubscriptionProviderConfig } from './subscription-providers.js';
import type { OAuthProviderConfig, ProviderSubscription, SubscriptionManager } from './subscriptions.js';
import type { ServiceConfig } from './service-registry.js';

export type AuthorizationInput =
  | { readonly ok: true; readonly code: string; readonly state: string; readonly iss?: string | undefined }
  | { readonly ok: false; readonly reason: string };

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Read what a user pasted to finish a sign-in: the full redirect URL from the browser.
 * Requires a valid http(s) redirect URL with a matching CSRF `state` parameter (no bare-code
 * or omitted-state bypasses), optional expected `redirectUri` origin + pathname match,
 * no provider error, a non-empty `code`, and at most one `iss`.
 */
export function readAuthorizationInput(
  input: string,
  pendingState?: string | undefined,
  redirectUri?: string | undefined,
): AuthorizationInput {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, reason: 'No authorization redirect address was given.' };
  if (!pendingState || pendingState.trim().length === 0) {
    return { ok: false, reason: 'No pending login state is available to verify this sign-in (missing CSRF state). Start the login again.' };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Paste the full redirect URL from your browser (including the state parameter for CSRF verification); bare authorization codes cannot be verified.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'Paste the full http(s) redirect URL from your browser (including the state parameter for CSRF verification).' };
  }
  if (redirectUri !== undefined && redirectUri.trim().length > 0) {
    let expected: URL;
    try {
      expected = new URL(redirectUri);
    } catch {
      return { ok: false, reason: 'The expected redirect address for this login is invalid. Start the login again.' };
    }
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
      return {
        ok: false,
        reason: `The pasted redirect address (${url.origin}${url.pathname}) does not match the expected redirect address (${expected.origin}${expected.pathname}). Paste the redirect from the latest login attempt.`,
      };
    }
  }
  const errorValues = url.searchParams.getAll('error');
  if (errorValues.length > 1) {
    return { ok: false, reason: 'The pasted address includes multiple "error" parameters. Start the login again.' };
  }
  const errorDescValues = url.searchParams.getAll('error_description');
  if (errorDescValues.length > 1) {
    return { ok: false, reason: 'The pasted address includes multiple "error_description" parameters. Start the login again.' };
  }
  const error = errorValues.length === 1 ? errorValues[0]! : null;
  if (error) {
    const description = errorDescValues.length === 1 ? errorDescValues[0]!.trim() : '';
    return { ok: false, reason: `The provider returned an error: ${error}${description ? ` (${description})` : ''}. Start the login again.` };
  }
  const stateValues = url.searchParams.getAll('state');
  if (stateValues.length === 0) {
    return { ok: false, reason: 'The pasted redirect address is missing the required state parameter (CSRF check failed). Paste the full redirect URL from the browser, or start the login again.' };
  }
  if (stateValues.length > 1 || !constantTimeEqual(stateValues[0]!, pendingState)) {
    return { ok: false, reason: 'The pasted address belongs to a different login attempt (state mismatch). Paste the redirect from the latest start, or start again.' };
  }
  const codeValues = url.searchParams.getAll('code');
  if (codeValues.length > 1) {
    return { ok: false, reason: 'The pasted address includes multiple "code" parameters. Start the login again.' };
  }
  const code = codeValues.length === 1 ? codeValues[0]! : '';
  if (code.trim().length === 0) {
    return { ok: false, reason: 'The pasted address has no code parameter. Paste the full redirect address from the browser.' };
  }
  const issValues = url.searchParams.getAll('iss');
  if (issValues.length > 1) {
    return { ok: false, reason: 'The pasted address includes multiple "iss" parameters (RFC 9207). Start the login again.' };
  }
  const iss = issValues.length === 1 ? issValues[0]! : null;
  return { ok: true, code, state: stateValues[0]!, ...(iss !== null ? { iss } : {}) };
}

/** What a sign-in needs from its host. */
export interface SubscriptionSignInDeps {
  readonly manager: Pick<SubscriptionManager, 'beginOAuthLogin' | 'completeOAuthLogin' | 'getPending'>;
  /** The provider's own service entry, when the person declared one. */
  readonly service: (provider: string) => ServiceConfig | null | undefined;
}

/** Refused before anything starts: the provider has no subscription sign-in. */
export class SubscriptionSignInUnavailableError extends Error {
  constructor(readonly provider: string) {
    super(`${provider} has no subscription sign-in.`);
    this.name = 'SubscriptionSignInUnavailableError';
  }
}

/** The address a sign-in returns to: the local listener's, or the address the provider shows the code at. */
function returnConfig(config: OAuthProviderConfig, listens: boolean): OAuthProviderConfig {
  if (!listens || !config.localCallback) return config.manualRedirectUri ? { ...config, redirectUri: config.manualRedirectUri } : config;
  return config;
}

export interface StartedSubscriptionSignIn {
  readonly provider: string;
  readonly source: 'service' | 'builtin';
  /** The address the person opens to sign in. */
  readonly authorizationUrl: string;
  /**
   * `on-its-own`: the browser comes back to a listener on this machine and the
   * sign-in finishes then (`completion` settles); `paste`: the page shows a
   * code or an address to paste into finish.
   */
  readonly finishes: 'on-its-own' | 'paste';
  /** Why it cannot finish on its own, when it was meant to. */
  readonly listenerNote?: string | undefined;
  /** Settles when the listener finished it (or failed); null when it finishes by paste. */
  readonly completion: Promise<ProviderSubscription> | null;
  /** Stop listening (the paste path stays open). */
  close(): void;
}

/**
 * Begin a sign-in. `listen`: wait for the browser to come back to this machine
 * (only when the provider returns to a local address).
 */
export async function beginSubscriptionSignIn(deps: SubscriptionSignInDeps, provider: string, listen: boolean): Promise<StartedSubscriptionSignIn> {
  const resolved = getSubscriptionProviderConfig(provider, deps.service(provider));
  if (!resolved) throw new SubscriptionSignInUnavailableError(provider);
  const listens = listen && Boolean(resolved.oauth.localCallback);
  let config = returnConfig(resolved.oauth, listens);
  let listener: Awaited<ReturnType<typeof createOAuthLocalListener>> | null = null;
  let listenerNote: string | undefined;
  if (listens && resolved.oauth.localCallback) {
    listener = await createOAuthLocalListener({
      expectedState: '',
      host: resolved.oauth.localCallback.host,
      port: resolved.oauth.localCallback.port,
      path: resolved.oauth.localCallback.path,
      ...(resolved.oauth.issuer ? { expectedIssuer: resolved.oauth.issuer } : {}),
      ...(resolved.oauth.requireIssuer !== undefined ? { requireIssuer: resolved.oauth.requireIssuer } : {}),
      deferResponse: true,
    }).catch((error: unknown) => {
      listenerNote = `It cannot finish on its own (${error instanceof Error ? error.message : String(error)}).`;
      return null;
    });
  }
  if (listener) config = { ...config, redirectUri: listener.redirectUri };
  let started: Awaited<ReturnType<SubscriptionSignInDeps['manager']['beginOAuthLogin']>>;
  try {
    started = await deps.manager.beginOAuthLogin(provider, config);
  } catch (error) {
    listener?.close();
    throw error;
  }
  listener?.setExpectedState(started.pending.state);
  const autoComplete = Boolean(listener) && (resolved.oauth.localCallback?.autoComplete ?? true);
  const finalConfig = config;
  const completion = autoComplete && listener
    ? listener.waitForCode().then(async (callback) => {
      try {
        const subscription = await deps.manager.completeOAuthLogin(provider, finalConfig, callback.code, {
          ...(callback.iss !== undefined ? { callbackIss: callback.iss } : {}),
        });
        callback.respond({ ok: true });
        return subscription;
      } catch (error) {
        callback.respond({
          ok: false,
          status: 403,
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }).finally(() => listener?.close())
    : null;
  if (!autoComplete) listener?.close();
  // A caller that does not wait (the paste path won, the listener was closed) leaves no unhandled rejection.
  void completion?.catch(() => {});
  return {
    provider,
    source: resolved.source,
    authorizationUrl: started.authorizationUrl,
    finishes: completion ? 'on-its-own' : 'paste',
    ...(listenerNote ? { listenerNote } : {}),
    completion,
    close: () => listener?.close(),
  };
}

/** Finish a sign-in with what the person pasted (a code or the redirect address). */
export async function finishSubscriptionSignIn(deps: SubscriptionSignInDeps, provider: string, codeOrAddress: string): Promise<ProviderSubscription> {
  const resolved = getSubscriptionProviderConfig(provider, deps.service(provider));
  if (!resolved) throw new SubscriptionSignInUnavailableError(provider);
  const pending = deps.manager.getPending(provider);
  const authorization = readAuthorizationInput(codeOrAddress, pending?.state, pending?.redirectUri);
  if (!authorization.ok) throw new Error(authorization.reason);
  return deps.manager.completeOAuthLogin(provider, returnConfig(resolved.oauth, false), authorization.code, {
    ...(authorization.iss !== undefined ? { callbackIss: authorization.iss } : {}),
  });
}
