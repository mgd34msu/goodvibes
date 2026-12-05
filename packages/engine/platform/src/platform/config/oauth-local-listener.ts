import { timingSafeEqual } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OAuthTokenExchangeError, verifyOAuthCallbackIssuer } from '../runtime/auth/oauth-core.js';
import { summarizeError } from '../utils/error-display.js';

export type OAuthLocalListenerOutcome =
  | { readonly ok: true; readonly message?: string | undefined }
  | { readonly ok: false; readonly status?: 400 | 403 | 500 | undefined; readonly message: string };

export interface OAuthLocalListenerConfig {
  readonly expectedState: string;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly path?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** Expected RFC 9207 issuer (`iss`) validated before accepting a callback. */
  readonly expectedIssuer?: string | undefined;
  /** When true, reject callbacks omitting RFC 9207 `iss` with HTTP 403. */
  readonly requireIssuer?: boolean | undefined;
  /** When true, enforce exact RFC 9207 §2.4 string matching on `iss` without trailing-slash folding. */
  readonly exactIssuer?: boolean | undefined;
  /**
   * Optional async validation / token-exchange hook invoked before sending HTTP 200 OK.
   * When it throws or returns `{ ok: false }`, the browser receives 400/403 error HTML
   * and `waitForCode()` rejects.
   */
  readonly onCallback?: ((result: {
    readonly code: string;
    readonly state: string;
    readonly iss?: string | undefined;
  }) => Promise<void | OAuthLocalListenerOutcome>) | undefined;
  /**
   * When true (default), defer writing HTTP 200 OK until `result.respond(outcome)` is called
   * (or `onCallback` resolves), so the browser never sees "Authentication completed." before
   * token exchange and issuer/state validation have succeeded.
   */
  readonly deferResponse?: boolean | undefined;
}

export interface OAuthLocalListenerResult {
  readonly code: string;
  readonly state: string;
  /** RFC 9207 `iss` query parameter from the authorization redirect, when present. */
  readonly iss?: string | undefined;
  /**
   * Complete the deferred HTTP response to the browser tab once token exchange / validation finishes.
   * Calling with `{ ok: true }` sends HTTP 200 OK; calling with `{ ok: false, ... }` sends 400/403 error HTML.
   */
  readonly respond: (outcome: OAuthLocalListenerOutcome) => void;
}

export interface OAuthLocalListener {
  readonly redirectUri: string;
  setExpectedState(state: string): void;
  waitForCode(): Promise<OAuthLocalListenerResult>;
  close(): void;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function successHtml(message: string): string {
  return `<!doctype html><html><body><h1>${escapeHtml(message)}</h1><p>You can close this window.</p></body></html>`;
}

function errorHtml(message: string): string {
  return `<!doctype html><html><body><h1>Authentication failed</h1><p>${escapeHtml(message)}</p></body></html>`;
}

const RESPONSE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Connection': 'close',
  'Cache-Control': 'no-store',
  'Pragma': 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
} as const;

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function formatUrlHost(rawHost: string): string {
  const bare = rawHost.replace(/^\[|\]$/g, '');
  return bare.includes(':') ? `[${bare}]` : bare;
}

export async function createOAuthLocalListener(config: OAuthLocalListenerConfig): Promise<OAuthLocalListener> {
  const rawHost = config.host ?? '127.0.0.1';
  const listenHost = rawHost.replace(/^\[|\]$/g, '');
  const urlHost = formatUrlHost(listenHost);
  const path = config.path ?? '/callback';
  const timeoutMs = config.timeoutMs ?? 180_000;
  const deferResponse = config.deferResponse ?? true;
  let expectedState = config.expectedState;
  let boundPort = config.port ?? 0;

  let server: Server | null = createServer();
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let responseDeadline: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  let inFlight = false;
  let pendingResponder: ((outcome: OAuthLocalListenerOutcome) => void) | null = null;
  let resolveWait: ((value: OAuthLocalListenerResult) => void) | null = null;
  let rejectWait: ((error: Error) => void) | null = null;

  const waitForCodePromise = new Promise<OAuthLocalListenerResult>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });

  void waitForCodePromise.catch(() => {});

  const clearTimers = (): void => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    if (responseDeadline) {
      clearTimeout(responseDeadline);
      responseDeadline = null;
    }
  };

  const closeServer = (force = false): void => {
    clearTimers();
    if (server) {
      const current = server;
      server = null;
      current.removeAllListeners('request');
      current.removeAllListeners('error');
      current.on('error', () => {});
      current.close();
      current.closeIdleConnections?.();
      if (force) {
        current.closeAllConnections?.();
      }
    }
  };

  const settleSuccess = (value: OAuthLocalListenerResult): void => {
    if (settled) return;
    settled = true;
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    resolveWait?.(value);
    resolveWait = null;
    rejectWait = null;
  };

  const settleFailure = (error: Error): void => {
    if (settled) return;
    settled = true;
    clearTimers();
    rejectWait?.(error);
    resolveWait = null;
    rejectWait = null;
  };

  let flushingResponse = false;

  const writeAndClose = (res: ServerResponse, status: number, body: string, forceClose = false): void => {
    if (res.writableEnded || res.destroyed) {
      closeServer(forceClose);
      return;
    }
    flushingResponse = true;
    res.writeHead(status, RESPONSE_HEADERS);
    res.end(body, () => {
      flushingResponse = false;
      closeServer(forceClose);
    });
  };

  const startDeferredResponse = (
    res: ServerResponse,
    onTimeout?: () => void,
  ): ((outcome: OAuthLocalListenerOutcome, forceClose?: boolean) => boolean) => {
    inFlight = true;
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    let responded = false;
    let pendingFinish: ((outcome: OAuthLocalListenerOutcome) => void) | null = null;
    const respond = (outcome: OAuthLocalListenerOutcome, forceClose = false): boolean => {
      if (responded) return false;
      responded = true;
      if (pendingFinish && pendingResponder === pendingFinish) {
        pendingResponder = null;
      }
      if (responseDeadline) {
        clearTimeout(responseDeadline);
        responseDeadline = null;
      }
      if (outcome.ok) {
        writeAndClose(res, 200, successHtml(outcome.message ?? 'Authentication completed.'), forceClose);
      } else {
        writeAndClose(res, outcome.status ?? 403, errorHtml(outcome.message), forceClose);
      }
      return true;
    };
    pendingFinish = (outcome: OAuthLocalListenerOutcome): void => {
      respond(outcome, true);
    };
    pendingResponder = pendingFinish;
    responseDeadline = setTimeout(() => {
      onTimeout?.();
      respond({ ok: false, status: 500, message: 'Timed out completing authentication.' }, true);
    }, Math.min(timeoutMs, 60_000));
    responseDeadline.unref?.();
    return respond;
  };

  const close = (): void => {
    settleFailure(new Error('OAuth listener closed.'));
    if (pendingResponder) {
      const finish = pendingResponder;
      pendingResponder = null;
      finish({ ok: false, status: 403, message: 'Authentication did not complete.' });
      return;
    }
    closeServer(!flushingResponse);
  };

  server.on('request', (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      if (req.method !== 'GET') {
        res.writeHead(405, { ...RESPONSE_HEADERS, Allow: 'GET' });
        res.end(errorHtml('Method not allowed.'));
        return;
      }

      const rawHostHeader = req.headers.host?.trim().toLowerCase() ?? '';
      const expectedHostWithPort = `${urlHost.toLowerCase()}:${boundPort}`;
      const expectedHosts = new Set<string>([expectedHostWithPort]);
      if (boundPort === 80) expectedHosts.add(urlHost.toLowerCase());
      if (!rawHostHeader || !expectedHosts.has(rawHostHeader)) {
        res.writeHead(400, RESPONSE_HEADERS);
        res.end(errorHtml('Invalid Host header.'));
        return;
      }

      const url = new URL(req.url ?? '', `http://${expectedHostWithPort}`);
      if (url.pathname !== path) {
        res.writeHead(404, RESPONSE_HEADERS);
        res.end(errorHtml('Callback route not found.'));
        return;
      }

      if (inFlight || settled) {
        res.writeHead(409, RESPONSE_HEADERS);
        res.end(errorHtml('Authentication callback already processed.'));
        return;
      }

      const stateValues = url.searchParams.getAll('state');
      const codeValues = url.searchParams.getAll('code');
      const errorValues = url.searchParams.getAll('error');
      const errorDescriptionValues = url.searchParams.getAll('error_description');
      const issValues = url.searchParams.getAll('iss');

      if (
        !expectedState
        || expectedState.trim().length === 0
        || stateValues.length !== 1
        || !constantTimeEqual(stateValues[0]!, expectedState)
      ) {
        res.writeHead(400, RESPONSE_HEADERS);
        res.end(errorHtml('State mismatch.'));
        return;
      }
      const state = stateValues[0]!;

      if (issValues.length > 1) {
        settleFailure(new Error('OAuth callback included multiple "iss" parameters (RFC 9207).'));
        writeAndClose(res, 400, errorHtml('Duplicate issuer parameter (RFC 9207).'));
        return;
      }
      const iss = issValues.length === 1 ? issValues[0]! : null;

      // RFC 9207 §2.4: validate `iss` BEFORE acting on error responses as well as success responses.
      if (iss !== null || config.expectedIssuer !== undefined || config.requireIssuer === true) {
        const issCheck = verifyOAuthCallbackIssuer({
          expectedIssuer: config.expectedIssuer,
          callbackIss: iss,
          requireIssuer: config.requireIssuer,
          exact: config.exactIssuer,
        });
        if (!issCheck.ok) {
          settleFailure(new Error(issCheck.reason));
          writeAndClose(res, 403, errorHtml(issCheck.reason));
          return;
        }
      }

      if (errorValues.length > 1) {
        settleFailure(new Error('OAuth callback included multiple "error" parameters.'));
        writeAndClose(res, 400, errorHtml('Duplicate error parameter.'));
        return;
      }
      if (errorDescriptionValues.length > 1) {
        settleFailure(new Error('OAuth callback included multiple "error_description" parameters.'));
        writeAndClose(res, 400, errorHtml('Duplicate error_description parameter.'));
        return;
      }
      const error = errorValues.length === 1 ? errorValues[0]! : null;
      const errorDescription = errorDescriptionValues.length === 1 ? errorDescriptionValues[0]!.trim() : '';

      if (error) {
        const detail = errorDescription ? `${error} (${errorDescription})` : error;
        settleFailure(new Error(`OAuth callback returned error: ${detail}`));
        writeAndClose(res, 400, errorHtml(`Provider returned error: ${detail}`));
        return;
      }

      if (codeValues.length > 1) {
        settleFailure(new Error('OAuth callback included multiple "code" parameters.'));
        writeAndClose(res, 400, errorHtml('Duplicate authorization code parameter.'));
        return;
      }
      const code = codeValues.length === 1 ? codeValues[0]! : '';
      if (code.trim().length === 0) {
        res.writeHead(400, RESPONSE_HEADERS);
        res.end(errorHtml('Authorization code missing.'));
        return;
      }

      if (config.onCallback) {
        const callbackInput = { code, state, ...(iss !== null ? { iss } : {}) };
        const respond = startDeferredResponse(res, () => {
          settleFailure(new Error('Timed out completing authentication.'));
        });
        void Promise.resolve()
          .then(() => config.onCallback!(callbackInput))
          .then((outcome) => {
            if (outcome && !outcome.ok) {
              const status = outcome.status ?? 403;
              settleFailure(new Error(outcome.message));
              respond({ ok: false, status, message: outcome.message });
              return;
            }
            const msg = outcome && outcome.ok && outcome.message ? outcome.message : 'Authentication completed.';
            if (respond({ ok: true, message: msg })) {
              settleSuccess({ ...callbackInput, respond: () => {} });
            }
          })
          .catch((err: unknown) => {
            const errorObj = err instanceof Error ? err : new Error(summarizeError(err));
            const status = errorObj instanceof OAuthTokenExchangeError && errorObj.status === 400 ? 400 : 403;
            settleFailure(errorObj);
            respond({ ok: false, status, message: errorObj.message });
          });
        return;
      }

      if (!deferResponse) {
        writeAndClose(res, 200, successHtml('Authentication completed.'));
        settleSuccess({ code, state, ...(iss !== null ? { iss } : {}), respond: () => {} });
        return;
      }

      // Defer HTTP 200 OK until the caller completes token exchange / validation via `respond(...)`.
      const respondInternal = startDeferredResponse(res);
      const respond = (outcome: OAuthLocalListenerOutcome): void => {
        respondInternal(outcome);
      };

      settleSuccess({ code, state, ...(iss !== null ? { iss } : {}), respond });
    } catch {
      res.writeHead(500, RESPONSE_HEADERS);
      res.end(errorHtml('Internal callback error.'));
    }
  });

  server.on('error', (error) => {
    settleFailure(error instanceof Error ? error : new Error(summarizeError(error)));
    closeServer();
  });

  const address = await new Promise<AddressInfo>((resolve, reject) => {
    server?.listen(config.port ?? 0, listenHost, () => {
      const currentAddress = server?.address();
      if (!currentAddress || typeof currentAddress === 'string') {
        reject(new Error('Failed to determine OAuth callback listener address.'));
        return;
      }
      resolve(currentAddress);
    });
    server?.once('error', reject);
  });
  boundPort = address.port;

  timeout = setTimeout(() => {
    settleFailure(new Error('Timed out waiting for OAuth callback.'));
    closeServer();
  }, timeoutMs);
  timeout.unref?.();

  return {
    redirectUri: `http://${urlHost}:${address.port}${path}`,
    setExpectedState: (state: string) => {
      expectedState = state;
    },
    waitForCode: () => waitForCodePromise,
    close,
  };
}
