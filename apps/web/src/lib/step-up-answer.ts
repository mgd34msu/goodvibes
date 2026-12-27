/** What is needed once the passkey is asked for: the challenge, the answer to it, and calls before there is a connection. */
import {
  fromService,
  isNotReached,
  NotReachedError,
  postRpc,
  relayBase64UrlEncode,
  type ActiveClientTransport,
  type SendRequest,
} from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { normalizeHttpUrlCandidate, resolveClientAuthToken } from './auth-token.ts';
import { getAppBasePath } from './desktop-bridge.ts';
import {
  asRecord,
  cachedStepUpWsTickets,
  callRpcWithStepUp,
  encodeAssertionPayload,
  normalizeWsTicketEndpointKey,
  parseStepUpChallenge,
  StepUpCancelledError,
  unwrapStepUpRawClient,
  type CallRpcWithStepUpOptions,
  type StepUpAssertionPayload,
  type StepUpChallengeData,
  type StepUpChallengePrompt,
  type StepUpRpcClient,
  type WebAuthnStepUpAssertionPayload,
} from './step-up-rpc.ts';

/** Canonical daemon header name from `modules/mod-remote-access/src/step-up-service.ts`. */
export const STEP_UP_ASSERTION_HEADER = 'x-goodvibes-stepup-assertion';

/** Why the passkey is asked for. What the service says about it is meant for programs. */
export function whyPasskey({ nextAction }: Pick<StepUpChallengePrompt, 'nextAction'>): string {
  if (nextAction === 'register-locally') {
    return 'On a device other than the computer GoodVibes runs on, this needs a passkey, and you have none yet. Add one there in Places, Remote Access, then try again.';
  }
  if (nextAction === 'mint-again') return 'That took too long. Use your passkey once more.';
  if (nextAction === 're-sign') return "That passkey wasn't accepted. Use one you have added to GoodVibes.";
  return 'On a device other than the computer GoodVibes runs on, this needs your passkey.';
}

/**
 * Serialize a WebAuthn `PublicKeyCredential` assertion into the exact base64url(JSON)
 * payload accepted by the daemon's `parseStepUpAssertionHeader()`.
 */
export function encodeWebAuthnStepUpAssertion(credential: PublicKeyCredential): string {
  const resp = credential.response as AuthenticatorAssertionResponse;
  const userHandleBytes = resp.userHandle && resp.userHandle.byteLength > 0
    ? new Uint8Array(resp.userHandle)
    : undefined;
  const payload: WebAuthnStepUpAssertionPayload = {
    credentialId: credential.id,
    clientDataJSONBase64Url: relayBase64UrlEncode(new Uint8Array(resp.clientDataJSON)),
    authenticatorDataBase64Url: relayBase64UrlEncode(new Uint8Array(resp.authenticatorData)),
    signatureBase64Url: relayBase64UrlEncode(new Uint8Array(resp.signature)),
    ...(userHandleBytes ? { userHandleBase64Url: relayBase64UrlEncode(userHandleBytes) } : {}),
  };
  return relayBase64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
}

function resolveHttpBaseUrl(client: StepUpRpcClient): string {
  const route = typeof client.getActiveRoute === 'function' ? client.getActiveRoute() : null;
  if (route?.httpBaseUrl && route.httpBaseUrl.trim().length > 0) {
    return normalizeHttpUrlCandidate(route.httpBaseUrl) ?? route.httpBaseUrl.trim().replace(/\/+$/, '');
  }
  const rawUrl = route?.url?.trim() ?? '';
  if (rawUrl) {
    const normalized = normalizeHttpUrlCandidate(rawUrl);
    if (normalized) return normalized;
  }
  if (typeof globalThis.window !== 'undefined' && globalThis.window.location?.origin) {
    return `${globalThis.window.location.origin.replace(/\/+$/, '')}${getAppBasePath()}`;
  }
  return 'http://127.0.0.1:4878';
}

/**
 * Submit a signed WebAuthn step-up assertion for a connection-level `STEP_UP_REQUIRED` prompt
 * (e.g. `POST /api/ws-ticket`, `POST /api/browser-session`, `POST /api/rpc/<method>`, or WS RPC).
 * Throws if the daemon rejects the assertion or no bound transport/endpoint can accept it.
 */
export async function submitConnectionStepUpAssertion(
  client: StepUpRpcClient,
  prompt: StepUpChallengePrompt,
  assertion: StepUpAssertionPayload,
  options?: CallRpcWithStepUpOptions | undefined,
): Promise<unknown> {
  const rawClient = unwrapStepUpRawClient(client);
  const encodedAssertion = encodeAssertionPayload(assertion);
  if (!encodedAssertion) {
    throw new StepUpCancelledError();
  }

  const boundMethod = prompt.method.trim().toUpperCase();
  const boundPath = prompt.path.trim();
  if (boundMethod === 'POST' && boundPath.startsWith('/api/rpc/')) {
    const rpcMethod = boundPath.slice('/api/rpc/'.length).trim();
    if (!rpcMethod) {
      throw new Error('Invalid step-up RPC binding path.');
    }
    return callRpcWithStepUp(
      rawClient,
      rpcMethod,
      prompt.sessionId ? { sessionId: prompt.sessionId } : undefined,
      encodedAssertion,
      options,
    );
  }

  if (boundMethod === 'POST' && boundPath.startsWith('/api/')) {
    const token = resolveClientAuthToken(rawClient, options?.token);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      [STEP_UP_ASSERTION_HEADER]: encodedAssertion,
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const transport: ActiveClientTransport = typeof rawClient.getActiveTransport === 'function'
      ? rawClient.getActiveTransport()
      : 'ws';
    const signal = options?.timeoutMs && options.timeoutMs > 0
      ? AbortSignal.timeout(options.timeoutMs)
      : undefined;
    let res: Response;
    if (transport === 'relay') {
      const tunnel = typeof rawClient.getRelayTunnel === 'function' ? rawClient.getRelayTunnel() : null;
      if (!tunnel || !tunnel.isConnected) {
        throw new NotReachedError();
      }
      res = await tunnel.fetch(boundPath, {
        method: 'POST',
        headers,
        body: '{}',
        ...(signal ? { signal } : {}),
      });
    } else {
      const fetchFn = options?.fetchImpl ?? globalThis.fetch;
      const base = resolveHttpBaseUrl(rawClient);
      res = await fromService(fetchFn(`${base}${boundPath}`, {
        method: 'POST',
        headers,
        body: '{}',
        ...(typeof globalThis.window !== 'undefined' ? { credentials: 'include' as RequestCredentials } : {}),
        ...(signal ? { signal } : {}),
      }), signal);
    }
    const rawText = await res.text();
    let parsed: Record<string, unknown> | null = null;
    if (rawText.trim()) {
      try {
        parsed = asRecord(JSON.parse(rawText));
      } catch {
        parsed = null;
      }
    }
    if (!res.ok || parsed?.['ok'] === false) {
      const msg = (typeof parsed?.['message'] === 'string' && parsed['message'].trim())
        || (typeof parsed?.['error'] === 'string' && parsed['error'].trim())
        || (rawText.trim() ? firstChars(rawText.trim(), 200) : `The passkey could not be checked (HTTP ${res.status}).`);
      const err = new Error(msg) as Error & Record<string, unknown>;
      err['status'] = res.status;
      if (parsed) {
        if (typeof parsed['code'] === 'string') err['code'] = parsed['code'];
        if (typeof parsed['refusalCode'] === 'string') err['refusalCode'] = parsed['refusalCode'];
        if (typeof parsed['nextAction'] === 'string') err['nextAction'] = parsed['nextAction'];
        if (Array.isArray(parsed['next'])) err['next'] = parsed['next'];
        if (parsed['stepUpChallenge'] !== undefined) err['stepUpChallenge'] = parsed['stepUpChallenge'];
      }
      throw err;
    }
    if (
      boundPath === '/api/ws-ticket'
      && parsed
      && typeof parsed['ticket'] === 'string'
      && parsed['ticket'].trim().length > 0
    ) {
      const rawExpires = parsed['expiresAt'];
      const expiresAt = typeof rawExpires === 'number' || typeof rawExpires === 'string'
        ? rawExpires
        : undefined;
      cacheStepUpMintedWsTicket(rawClient, parsed['ticket'].trim(), expiresAt, token);
    }
    return parsed ?? { ok: true };
  }

  if (boundMethod === 'WS' && boundPath && boundPath !== 'rpc') {
    return callRpcWithStepUp(
      rawClient,
      boundPath,
      prompt.sessionId ? { sessionId: prompt.sessionId } : undefined,
      encodedAssertion,
      options,
    );
  }

  throw new Error("A passkey can't be used for this connection.");
}

const DEFAULT_WS_TICKET_TTL_MS = 60_000;

/**
 * Store a single-use WS ticket freshly minted via step-up verified `POST /api/ws-ticket`
 * so the immediate `client.resume()` handshake consumes it instead of issuing a fresh
 * unauthenticated `POST /api/ws-ticket` that loops back to `428 STEP_UP_REQUIRED`.
 */
export function cacheStepUpMintedWsTicket(
  clientOrHttpBaseUrl: StepUpRpcClient | string,
  ticket: string,
  expiresAt?: number | string | undefined,
  explicitToken?: string | undefined,
): void {
  const cleanTicket = ticket.trim();
  if (!cleanTicket) return;
  const rawClient = typeof clientOrHttpBaseUrl === 'string'
    ? null
    : unwrapStepUpRawClient(clientOrHttpBaseUrl);
  const base = typeof clientOrHttpBaseUrl === 'string'
    ? clientOrHttpBaseUrl.trim().replace(/\/+$/, '')
    : resolveHttpBaseUrl(rawClient!);
  if (!base) return;
  let expiresAtMs = Date.now() + DEFAULT_WS_TICKET_TTL_MS;
  if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
    expiresAtMs = Math.min(expiresAt, Date.now() + 5 * 60_000);
  } else if (typeof expiresAt === 'string' && expiresAt.trim()) {
    const parsedTs = Date.parse(expiresAt);
    if (Number.isFinite(parsedTs) && parsedTs > Date.now()) {
      expiresAtMs = Math.min(parsedTs, Date.now() + 5 * 60_000);
    }
  }
  const boundToken = explicitToken?.trim() || (rawClient ? resolveClientAuthToken(rawClient) : undefined);
  const key = normalizeWsTicketEndpointKey(`${base}/api/ws-ticket`);
  cachedStepUpWsTickets.set(key, {
    ticket: cleanTicket,
    expiresAtMs,
    ...(boundToken ? { expectedBearerToken: boundToken } : {}),
  });
}

export async function postRpcOverHttpOrRelay<TResult = unknown>(
  rawClient: StepUpRpcClient,
  rpcMethod: string,
  params?: Record<string, unknown> | undefined,
  stepUpAssertion?: string | undefined,
  options?: CallRpcWithStepUpOptions | undefined,
): Promise<TResult> {
  const transport: ActiveClientTransport = typeof rawClient.getActiveTransport === 'function'
    ? rawClient.getActiveTransport()
    : 'ws';
  const useRelayTunnel =
    transport === 'relay'
    || (typeof rawClient.getActiveRoute === 'function' && rawClient.getActiveRoute()?.kind === 'relay');
  // All of a call goes to where it began, also when it takes several requests
  const tunnel = useRelayTunnel && typeof rawClient.getRelayTunnel === 'function' ? rawClient.getRelayTunnel() : null;
  const base = useRelayTunnel ? '' : resolveHttpBaseUrl(rawClient);
  const sendOverRelay: SendRequest = async (path, init) => {
    if (!tunnel || !tunnel.isConnected) {
      throw new NotReachedError();
    }
    return tunnel.fetch(path, init);
  };
  const sendOverHttp: SendRequest = (path, init) => {
    const fetchFn = options?.fetchImpl ?? globalThis.fetch;
    return fetchFn(`${base}${path}`, {
      ...init,
      ...(typeof globalThis.window !== 'undefined' ? { credentials: 'include' as RequestCredentials } : {}),
    });
  };
  const res = await postRpc(useRelayTunnel ? sendOverRelay : sendOverHttp, {
    method: rpcMethod,
    params,
    token: resolveClientAuthToken(rawClient, options?.token),
    idempotencyKey: options?.idempotencyKey,
    stepUpAssertion,
    repeatable: options?.idempotencyKey !== undefined,
    signal: options?.signal ?? (options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined),
  }, tunnel);

  const rawText = res.text;
  let parsed: Record<string, unknown> | null = null;
  if (rawText.trim()) {
    try {
      const raw: unknown = JSON.parse(rawText);
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }
  if (!res.ok || parsed?.['ok'] === false) {
    const nestedErr = parsed?.['error'] && typeof parsed['error'] === 'object' && !Array.isArray(parsed['error'])
      ? (parsed['error'] as Record<string, unknown>)
      : undefined;
    const flatErrText = typeof parsed?.['error'] === 'string' && parsed['error'].trim()
      ? parsed['error'].trim()
      : undefined;
    const msg = (typeof nestedErr?.['message'] === 'string' && nestedErr['message'].trim())
      || flatErrText
      || (typeof parsed?.['message'] === 'string' && parsed['message'].trim())
      || (rawText.trim() ? firstChars(rawText.trim(), 200) : `RPC failed (${res.status})`);
    const err = new Error(msg) as Error & Record<string, unknown>;
    err['status'] = res.status;
    if (parsed) {
      const code = parsed['code'] ?? nestedErr?.['code'];
      const refusalCode = parsed['refusalCode'] ?? nestedErr?.['refusalCode'];
      const nextAction = parsed['nextAction'] ?? nestedErr?.['nextAction'];
      const next = parsed['next'] ?? nestedErr?.['next'];
      const challengeId = parsed['challengeId'] ?? nestedErr?.['challengeId'];
      const rpId = parsed['rpId'] ?? nestedErr?.['rpId'];
      const allowCredentialIds = parsed['allowCredentialIds'] ?? nestedErr?.['allowCredentialIds'];
      const stepUpChallenge = parsed['stepUpChallenge'] ?? nestedErr?.['stepUpChallenge'];
      if (typeof code === 'string') err['code'] = code;
      if (typeof refusalCode === 'string') err['refusalCode'] = refusalCode;
      if (typeof nextAction === 'string') err['nextAction'] = nextAction;
      if (Array.isArray(next)) err['next'] = next;
      if (typeof challengeId === 'string') err['challengeId'] = challengeId;
      if (typeof rpId === 'string') err['rpId'] = rpId;
      if (Array.isArray(allowCredentialIds)) err['allowCredentialIds'] = allowCredentialIds;
      if (stepUpChallenge !== undefined) err['stepUpChallenge'] = stepUpChallenge;
      if (nestedErr) err['error'] = nestedErr;
      else if (flatErrText) err['error'] = flatErrText;
    }
    throw err;
  }
  if (!parsed) {
    throw new Error(`Invalid non-JSON RPC response (${res.status})`);
  }
  return parsed['result'] as TResult;
}

/**
 * Mint a request-bound WebAuthn step-up challenge via `stepup.challenge.mint`.
 * When the WebSocket transport is not yet open (e.g. connection-level `428 STEP_UP_REQUIRED`
 * from `POST /api/ws-ticket` or `POST /api/browser-session`), mints over HTTP `POST /api/rpc`
 * (or the active E2EE relay tunnel) instead of deadlocking on an unopened WebSocket.
 */
export async function mintStepUpChallenge(
  client: StepUpRpcClient,
  request: {
    readonly method: string;
    readonly path: string;
    readonly sessionId?: string | undefined;
  },
  options?: CallRpcWithStepUpOptions | undefined,
): Promise<StepUpChallengeData> {
  const rawClient = unwrapStepUpRawClient(client);
  const params: Record<string, unknown> = {
    method: request.method,
    path: request.path,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
  };
  const transport: ActiveClientTransport = typeof rawClient.getActiveTransport === 'function'
    ? rawClient.getActiveTransport()
    : 'ws';
  const connectionState = typeof rawClient.getState === 'function'
    ? rawClient.getState().connection
    : undefined;
  const shouldUseHttpDirectly =
    transport === 'ws' && connectionState !== undefined && connectionState !== 'connected';

  let rawMint: unknown;
  if (shouldUseHttpDirectly) {
    rawMint = await postRpcOverHttpOrRelay<unknown>(rawClient, 'stepup.challenge.mint', params, undefined, options);
  } else {
    try {
      rawMint = await rawClient.call<unknown>('stepup.challenge.mint', params);
    } catch (err) {
      const canFallbackToHttp =
        transport === 'ws'
        && isNotReached(err)
        && (typeof rawClient.getActiveRoute === 'function'
          || typeof rawClient.getState === 'function'
          || options?.fetchImpl !== undefined);
      if (!canFallbackToHttp) {
        throw err;
      }
      rawMint = await postRpcOverHttpOrRelay<unknown>(rawClient, 'stepup.challenge.mint', params, undefined, options);
    }
  }
  const challenge = parseStepUpChallenge(rawMint);
  if (!challenge) {
    throw new Error('The service sent nothing a passkey can answer.');
  }
  return challenge;
}
