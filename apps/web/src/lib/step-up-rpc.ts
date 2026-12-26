import {
  fromService,
  isNotReached,
  NotReachedError,
  postRpc,
  relayBase64UrlEncode,
  type ActiveClientTransport,
  type GoodVibesClient,
  type ProgramRpcCall,
  type SendRequest,
} from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { getAppBasePath } from './desktop-bridge.ts';
import { askOnce } from './pressed-twice.ts';
import { errMsg } from './rpc-helpers.ts';
import { safeGetSessionStorage } from './safe-browser.ts';

/** Canonical daemon header name from `modules/mod-remote-access/src/step-up-service.ts`. */
export const STEP_UP_ASSERTION_HEADER = 'x-goodvibes-stepup-assertion';

/**
 * Exact WebAuthn assertion JSON schema expected by `parseStepUpAssertionHeader()`
 * in `modules/mod-remote-access/src/step-up-service.ts`.
 */
export interface WebAuthnStepUpAssertionPayload {
  readonly credentialId: string;
  readonly clientDataJSONBase64Url: string;
  readonly authenticatorDataBase64Url: string;
  readonly signatureBase64Url: string;
  readonly userHandleBase64Url?: string | undefined;
}

export interface StepUpChallengeData {
  readonly challengeId?: string | undefined;
  readonly challenge: string;
  readonly rpId?: string | undefined;
  readonly allowCredentialIds?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface StepUpChallengePrompt {
  readonly promptId?: string | undefined;
  readonly code?: string | undefined;
  readonly method: string;
  readonly path: string;
  readonly sessionId?: string | undefined;
  readonly reason?: string | undefined;
  readonly refusalCode?: string | undefined;
  readonly nextAction?: string | undefined;
  readonly next?: readonly string[] | undefined;
  readonly stepUpChallenge?: StepUpChallengeData | undefined;
  /** The name of the machine it is for, when that isn't the open one. */
  readonly machine?: string | undefined;
}

export const PASSKEY_NOT_USED = "The passkey wasn't used. Try again.";

/** Why the passkey is asked for. What the service says about it is meant for programs. */
export function whyPasskey({ nextAction }: Pick<StepUpChallengePrompt, 'nextAction'>): string {
  if (nextAction === 'register-locally') {
    return 'You are using GoodVibes from elsewhere, so this needs a passkey, and you have none yet. Add one in Places, Remote Access, on the computer GoodVibes runs on, then try again.';
  }
  if (nextAction === 'mint-again') return 'That took too long. Use your passkey once more.';
  if (nextAction === 're-sign') return "That passkey wasn't accepted. Use one you have added to GoodVibes.";
  return 'You are using GoodVibes from elsewhere, so this needs your passkey.';
}

let stepUpPromptSeq = 0;

/** Generate a monotonic prompt identity so queued or concurrent step-up prompts never collide. */
export function nextStepUpPromptId(): string {
  stepUpPromptSeq += 1;
  return `stepup_${stepUpPromptSeq}`;
}

export interface StepUpRequestBinding {
  readonly transport: ActiveClientTransport;
  readonly method: 'WS' | 'POST';
  readonly path: string;
  readonly sessionId?: string | undefined;
}

export interface StepUpClientCallOptions {
  readonly idempotencyKey?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stepUpAssertion?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly isShown?: boolean | undefined;
}

export type StepUpRpcClient = Pick<GoodVibesClient, 'call'> & {
  readonly getState?: GoodVibesClient['getState'] | undefined;
  readonly getActiveTransport?: GoodVibesClient['getActiveTransport'] | undefined;
  readonly getActiveRoute?: GoodVibesClient['getActiveRoute'] | undefined;
  readonly getRelayTunnel?: GoodVibesClient['getRelayTunnel'] | undefined;
  readonly getAuthToken?: (() => string | undefined) | undefined;
};

export interface ClientWithOptionalAuthToken {
  readonly getAuthToken?: (() => string | undefined) | undefined;
  readonly getActiveRoute?: GoodVibesClient['getActiveRoute'] | undefined;
}

export interface CallRpcWithStepUpOptions {
  readonly token?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly isShown?: boolean | undefined;
  readonly onRunning?: (() => void) | undefined;
}

export type StepUpAssertionPayload = string | WebAuthnStepUpAssertionPayload;

export interface StepUpChallengeContext {
  readonly client: GoodVibesClient;
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
  readonly prompt: StepUpChallengePrompt;
  readonly binding: StepUpRequestBinding;
  readonly error: unknown;
  /**
   * Execute the exact bound RPC retry with the provided WebAuthn assertion.
   * Challenge handlers that invoke `retryWithAssertion(assertion)` inside a modal's
   * `onVerified` callback can await the retried RPC before closing the modal (so retry
   * errors surface in-modal); `createStepUpAwareClientProxy` then resolves the original
   * `client.call(...)` with the exact retried result without issuing a duplicate RPC.
   * `onRunning` says that the service works on it: from then on the modal isn't needed, and the original call
   * ends as the retried one does.
   */
  readonly retryWithAssertion: (assertion: StepUpAssertionPayload, onRunning?: () => void) => Promise<unknown>;
}

/** Ends with a call, or as soon as the service works on it: what takes long goes on without the question for the passkey. */
export function untilRunning(call: (onRunning: () => void) => Promise<unknown>): Promise<void> {
  return new Promise((resolve, reject) => { call(resolve).then(() => resolve(), reject); });
}

export type StepUpChallengeHandler = (
  ctx: StepUpChallengeContext,
) => Promise<StepUpAssertionPayload | null | undefined | void>;

/**
 * Resolve the active bearer token strictly for the target client/host:
 * 1. Explicit caller override (`explicitToken`), if provided;
 * 2. Authoritative live in-memory token on `GoodVibesClient` (`client.getAuthToken()`): when the
 *    client implements `getAuthToken`, its return value (including `undefined` for cookie-auth or
 *    `clearToken: true` peers) is authoritative and NEVER falls back to unscoped `sessionStorage`;
 * 3. For minimal legacy stubs lacking `getAuthToken()`, only consult `sessionStorage['gv_ws_token']`
 *    when `sessionStorage['gv_ws_url']` is present and matches the client's exact non-relay active route.
 */
export function resolveClientAuthToken(
  client: (object & ClientWithOptionalAuthToken) | null | undefined,
  explicitToken?: string | undefined,
): string | undefined {
  if (typeof explicitToken === 'string' && explicitToken.trim().length > 0) {
    return explicitToken.trim();
  }
  if (typeof client?.getAuthToken === 'function') {
    const liveToken = client.getAuthToken();
    return typeof liveToken === 'string' && liveToken.trim().length > 0
      ? liveToken.trim()
      : undefined;
  }
  if (typeof client?.getActiveRoute !== 'function') {
    return undefined;
  }
  const route = client.getActiveRoute();
  if (!route || route.kind === 'relay') {
    return undefined;
  }
  const storedUrl = safeGetSessionStorage('gv_ws_url');
  const storedToken = safeGetSessionStorage('gv_ws_token');
  if (!storedUrl || !storedToken || !storedToken.trim()) {
    return undefined;
  }
  const routeTarget = normalizeHttpUrlCandidate(route.httpBaseUrl ?? route.url ?? '');
  const storedTarget = normalizeHttpUrlCandidate(storedUrl);
  if (!routeTarget || !storedTarget || routeTarget.toLowerCase() !== storedTarget.toLowerCase()) {
    return undefined;
  }
  return storedToken.trim();
}

export class StepUpCancelledError extends Error {
  readonly code = 'STEP_UP_CANCELLED';
  /** `cause` is why the call failed, when nobody could be asked any more. */
  constructor(message = PASSKEY_NOT_USED, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StepUpCancelledError';
  }
}

export function isStepUpCancelledError(err: unknown): boolean {
  return err instanceof StepUpCancelledError
    || (Boolean(err) && typeof err === 'object' && (err as { code?: unknown }).code === 'STEP_UP_CANCELLED');
}

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

function tryParseJsonRecord(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function parseStepUpChallenge(raw: unknown): StepUpChallengeData | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const challenge = typeof rec['challenge'] === 'string' && rec['challenge'].trim() ? rec['challenge'].trim() : undefined;
  if (!challenge) return undefined;
  const challengeId = typeof rec['challengeId'] === 'string' && rec['challengeId'].trim()
    ? rec['challengeId'].trim()
    : undefined;
  const rpId = typeof rec['rpId'] === 'string' && rec['rpId'].trim() ? rec['rpId'].trim() : undefined;
  const allowCredentialIds = Array.isArray(rec['allowCredentialIds'])
    ? rec['allowCredentialIds'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  let timeoutMs = typeof rec['timeoutMs'] === 'number' && Number.isFinite(rec['timeoutMs'])
    ? rec['timeoutMs']
    : undefined;
  if (
    timeoutMs === undefined
    && typeof rec['expiresAt'] === 'number'
    && typeof rec['issuedAt'] === 'number'
    && Number.isFinite(rec['expiresAt'] - rec['issuedAt'])
    && rec['expiresAt'] > rec['issuedAt']
  ) {
    timeoutMs = Math.max(5_000, Math.min(300_000, rec['expiresAt'] - rec['issuedAt']));
  }
  return {
    ...(challengeId ? { challengeId } : {}),
    challenge,
    ...(rpId ? { rpId } : {}),
    ...(allowCredentialIds && allowCredentialIds.length > 0 ? { allowCredentialIds } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

const STEP_UP_MESSAGE_RE =
  /STEP_UP_REQUIRED|\b(?:http\s+428|status(?:\s+code)?[:\s]+428|precondition required)\b|\(428\)|step[- ]?up (?:verification |challenge )?(?:required|failed|was not found|binding)|passkey step[- ]?up|x-goodvibes-stepup-assertion|no active passkey registered/i;

/**
 * Detect whether an RPC error or daemon response requires WebAuthn passkey step-up (`STEP_UP_REQUIRED` / `428` / `refusalCode` / `stepUpChallenge`).
 */
export function isStepUpRequiredError(err: unknown): boolean {
  if (isStepUpCancelledError(err)) return false;
  const rec = asRecord(err);
  if (rec) {
    if (rec['code'] === 'STEP_UP_REQUIRED' || rec['status'] === 428) return true;
    if (typeof rec['refusalCode'] === 'string' && rec['refusalCode'].trim().length > 0) return true;
    if (typeof rec['nextAction'] === 'string' && /step.?up|passkey|webauthn/i.test(rec['nextAction'])) return true;
    if (parseStepUpChallenge(rec['stepUpChallenge']) || parseStepUpChallenge(rec)) return true;
    const nested = asRecord(rec['error']) ?? asRecord(rec['cause']) ?? asRecord(rec['data']) ?? asRecord(rec['details']);
    if (nested && isStepUpRequiredError(nested)) return true;
    if (typeof rec['error'] === 'string' && STEP_UP_MESSAGE_RE.test(rec['error'])) return true;
  }
  const msg = errMsg(err);
  const parsedFromMsg = tryParseJsonRecord(msg);
  if (parsedFromMsg && isStepUpRequiredError(parsedFromMsg)) return true;
  return STEP_UP_MESSAGE_RE.test(msg);
}

function readStringField(
  primary: Record<string, unknown> | null,
  secondary: Record<string, unknown> | null,
  key: string,
): string | undefined {
  const a = primary?.[key];
  if (typeof a === 'string' && a.trim().length > 0) return a.trim();
  const b = secondary?.[key];
  if (typeof b === 'string' && b.trim().length > 0) return b.trim();
  return undefined;
}

function readStringArrayField(
  primary: Record<string, unknown> | null,
  secondary: Record<string, unknown> | null,
  key: string,
): string[] | undefined {
  const raw = Array.isArray(primary?.[key])
    ? primary?.[key]
    : Array.isArray(secondary?.[key])
      ? secondary?.[key]
      : undefined;
  if (!raw) return undefined;
  const cleaned = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Extract structured WebAuthn step-up prompt details from an error or daemon payload,
 * handling structured WS `GoodVibesRpcError`, nested `error` objects, and flat `{ code, error: "<string>" }` relay responses.
 */
export function extractStepUpPrompt(
  err: unknown,
  fallback?: { readonly method?: string | undefined; readonly path?: string | undefined; readonly sessionId?: string | undefined },
): StepUpChallengePrompt | null {
  if (!isStepUpRequiredError(err)) return null;
  const rawRec = asRecord(err);
  const jsonRec = !rawRec ? tryParseJsonRecord(errMsg(err)) : (tryParseJsonRecord(errMsg(err)) ?? null);
  const rec = rawRec ?? jsonRec;
  const nested = rec
    ? (asRecord(rec['error']) ?? asRecord(rec['data']) ?? asRecord(rec['details']) ?? jsonRec ?? rec)
    : null;

  const baseChallenge =
    parseStepUpChallenge(nested?.['stepUpChallenge'])
    ?? parseStepUpChallenge(rec?.['stepUpChallenge'])
    ?? parseStepUpChallenge(nested)
    ?? parseStepUpChallenge(rec);
  const topRpId = readStringField(nested, rec, 'rpId');
  const topAllowCredentialIds = readStringArrayField(nested, rec, 'allowCredentialIds');
  const stepUpChallenge: StepUpChallengeData | undefined = baseChallenge
    ? {
        ...baseChallenge,
        ...(!baseChallenge.rpId && topRpId ? { rpId: topRpId } : {}),
        ...(!baseChallenge.allowCredentialIds && topAllowCredentialIds
          ? { allowCredentialIds: topAllowCredentialIds }
          : {}),
      }
    : undefined;

  const refusalCode = readStringField(nested, rec, 'refusalCode');
  const nextAction = readStringField(nested, rec, 'nextAction');
  const next = readStringArrayField(nested, rec, 'next');

  const flatErrorString = typeof rec?.['error'] === 'string' && rec['error'].trim()
    ? rec['error'].trim()
    : typeof nested?.['error'] === 'string' && nested['error'].trim()
      ? nested['error'].trim()
      : undefined;

  const reason =
    readStringField(nested, rec, 'message')
    ?? flatErrorString
    ?? errMsg(err);

  const method = readStringField(nested, rec, 'method') ?? fallback?.method ?? 'WS';
  const path = readStringField(nested, rec, 'path') ?? fallback?.path ?? 'rpc';
  const sessionId = readStringField(nested, rec, 'sessionId') ?? fallback?.sessionId;

  return {
    promptId: nextStepUpPromptId(),
    code: 'STEP_UP_REQUIRED',
    method,
    path,
    ...(sessionId ? { sessionId } : {}),
    reason,
    ...(refusalCode ? { refusalCode } : {}),
    ...(nextAction ? { nextAction } : {}),
    ...(next && next.length > 0 ? { next } : {}),
    ...(stepUpChallenge ? { stepUpChallenge } : {}),
  };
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

/**
 * Compute the exact daemon step-up request binding (`method`, `path`, optional `sessionId`)
 * for an RPC call based on the client's active transport:
 * - WS: `{ method: 'WS', path: rpcMethod }`
 * - Relay / SSE (`POST /api/rpc`): `{ method: 'POST', path: '/api/rpc/' + rpcMethod }`
 */
export function resolveStepUpRpcBinding(
  client: StepUpRpcClient | null | undefined,
  rpcMethod: string,
  sessionId?: string | undefined,
): StepUpRequestBinding {
  const transport: ActiveClientTransport = typeof client?.getActiveTransport === 'function'
    ? client.getActiveTransport()
    : 'ws';
  const cleanSessionId = typeof sessionId === 'string' && sessionId.trim().length > 0
    ? sessionId.trim()
    : undefined;
  if (transport === 'relay' || transport === 'sse') {
    return {
      transport,
      method: 'POST',
      path: `/api/rpc/${rpcMethod}`,
      ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
    };
  }
  return {
    transport: 'ws',
    method: 'WS',
    path: rpcMethod,
    ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
  };
}

function normalizeHttpUrlCandidate(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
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

interface CachedStepUpWsTicket {
  readonly ticket: string;
  readonly expiresAtMs: number;
  readonly expectedBearerToken?: string | undefined;
}

const DEFAULT_WS_TICKET_TTL_MS = 60_000;
const cachedStepUpWsTickets = new Map<string, CachedStepUpWsTicket>();

function normalizeWsTicketEndpointKey(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '').toLowerCase();
}

function readBearerTokenFromHeaders(headers: HeadersInit | undefined): string | undefined {
  if (!headers) return undefined;
  let authHeader: string | null = null;
  if (headers instanceof Headers) {
    authHeader = headers.get('authorization');
  } else if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === 'authorization');
    authHeader = found?.[1] ?? null;
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'authorization') {
        authHeader = v;
        break;
      }
    }
  }
  if (!authHeader) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  return token ? token : undefined;
}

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

/** Clear all cached single-use step-up WS tickets (e.g. on sign-out, reconnect, or pool disposal). */
export function clearCachedStepUpWsTickets(): void {
  cachedStepUpWsTickets.clear();
}

/**
 * Wrap `fetch` for `GoodVibesClient` / `MultiEnvironmentConnectionPool` so that when
 * `POST <base>/api/ws-ticket` runs immediately after connection-level step-up minted a
 * ticket, the single-use ticket is consumed once and supplied to the WebSocket upgrade.
 */
export function createStepUpAwareFetch(baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const urlStr = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    if (method === 'POST' && urlStr) {
      const key = normalizeWsTicketEndpointKey(urlStr);
      const cached = cachedStepUpWsTickets.get(key);
      if (cached) {
        if (cached.expiresAtMs <= Date.now()) {
          cachedStepUpWsTickets.delete(key);
        } else {
          const reqToken = readBearerTokenFromHeaders(init?.headers)
            ?? (input instanceof Request ? readBearerTokenFromHeaders(input.headers) : undefined);
          const tokenMatches = cached.expectedBearerToken
            ? reqToken === cached.expectedBearerToken
            : reqToken === undefined;
          if (tokenMatches) {
            cachedStepUpWsTickets.delete(key);
            return new Response(
              JSON.stringify({ ok: true, ticket: cached.ticket, expiresAt: cached.expiresAtMs }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
        }
      }
    }
    return baseFetch(input, init);
  }) as typeof fetch;
}

async function postRpcOverHttpOrRelay<TResult = unknown>(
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

/**
 * Execute an RPC call with optional WebAuthn step-up assertion using the exact
 * wire contract required by the active transport:
 * - Direct/Relayed WS: passes `{ stepUpAssertion }` as top-level `WsClientFrame.stepUpAssertion`
 *   via `client.call(method, params, { stepUpAssertion })` (NEVER mutating `params`, so `.strict()` Zod RPCs succeed)
 * - Relay / SSE (`POST /api/rpc`): sends top-level `stepUpAssertion` AND
 *   `x-goodvibes-stepup-assertion` HTTP header (never burying it in `params`)
 */
export async function callRpcWithStepUp<TResult = unknown>(
  client: StepUpRpcClient,
  rpcMethod: string,
  params?: Record<string, unknown> | undefined,
  stepUpAssertion?: string | undefined,
  options?: CallRpcWithStepUpOptions | undefined,
): Promise<TResult> {
  const rawClient = unwrapStepUpRawClient(client);
  const callOptions = {
    ...(stepUpAssertion ? { stepUpAssertion } : {}),
    ...(options?.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.isShown ? { isShown: true } : {}),
    ...(options?.onRunning ? { onRunning: options.onRunning } : {}),
  };
  if (!stepUpAssertion) {
    return Object.keys(callOptions).length > 0
      ? rawClient.call<TResult>(rpcMethod, params, callOptions)
      : rawClient.call<TResult>(rpcMethod, params);
  }
  const transport: ActiveClientTransport = typeof rawClient.getActiveTransport === 'function'
    ? rawClient.getActiveTransport()
    : 'ws';
  // Before there is a connection only a request of its own gets through. After that the client also fetches lost answers.
  const needsOwnRequest = (transport === 'relay' || transport === 'sse')
    && (options?.token !== undefined || options?.fetchImpl !== undefined
      || rawClient.getState?.().connection !== 'connected');

  return needsOwnRequest
    ? postRpcOverHttpOrRelay<TResult>(rawClient, rpcMethod, params, stepUpAssertion, options)
    : rawClient.call<TResult>(rpcMethod, params, callOptions);
}

const stepUpRawClientMap = new WeakMap<object, StepUpRpcClient>();

export function isStepUpAwareClientProxy(client: unknown): boolean {
  return Boolean(client && typeof client === 'object' && stepUpRawClientMap.has(client));
}

/**
 * Unwrap a `createStepUpAwareClientProxy` wrapper to retrieve the underlying raw client.
 * Returns `client` unchanged if it is not wrapped.
 */
export function unwrapStepUpRawClient<TClient extends StepUpRpcClient>(client: TClient): TClient {
  let current: StepUpRpcClient = client;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== 'object') {
      break;
    }
    const raw = stepUpRawClientMap.get(current);
    if (!raw || raw === current) {
      break;
    }
    current = raw;
  }
  return current as TClient;
}

/** For calls nobody pressed a button for: they never ask for the passkey, and are refused where it is needed. */
export function quietly(host: StepUpRpcClient): ProgramRpcCall {
  const raw = unwrapStepUpRawClient(host);
  return (method, params, options) => raw.call(method, params, options);
}

/** What a page needs of the client to read something. */
export type Asker = Pick<GoodVibesClient, 'call'>;

/**
 * Reads what one press asked for. When several of its calls need the passkey they ask one after the other, and no more
 * once the person closed the question. `onStartedOver` is called when all of it is asked for anew with the passkey, so
 * that the answers hold what changed until then.
 */
export function askingInTurn(client: GoodVibesClient, onStartedOver?: () => void): Asker {
  const inTurn = workInTurn(client, onStartedOver);
  return { call: <T>(...args: Parameters<GoodVibesClient['call']>): Promise<T> => inTurn((from) => from.call<T>(...args)) };
}

/** The same for work that is done anew when its turn has come, for it can go on with what the one before it got. */
export function workInTurn(client: GoodVibesClient, onStartedOver?: () => void): <T>(work: (from: Asker) => Promise<T>) => Promise<T> {
  const raw = unwrapStepUpRawClient(client);
  let closed: unknown;
  let before: Promise<unknown> = Promise.resolve();
  let isAnswered = false;
  return async <T>(work: (from: Asker) => Promise<T>): Promise<T> => {
    try {
      const answer = await work(raw);
      isAnswered = true;
      return answer;
    } catch (err) {
      if (!isStepUpRequiredError(err)) throw err;
      if (!isAnswered) onStartedOver?.();
    }
    const asked = before.then(async () => {
      if (closed !== undefined) throw closed;
      const answer = await work(client);
      isAnswered = true;
      return answer;
    });
    before = asked.catch((err: unknown) => {
      if (isStepUpCancelledError(err)) closed = err;
    });
    return asked;
  };
}

/** It needs the passkey, and nobody was asked for it or the person closed the question. */
export const isPasskeyMissing = (err: unknown): boolean => isStepUpCancelledError(err) || isStepUpRequiredError(err);

function encodeAssertionPayload(payload: StepUpAssertionPayload): string {
  if (typeof payload === 'string') {
    return payload.trim();
  }
  return relayBase64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
}

/**
 * Wrap a `GoodVibesClient` in a transparent step-up-aware `Proxy` so ANY `client.call(...)`
 * anywhere in the WebUI (across every view, modal, terminal, or helper) automatically handles
 * `428 STEP_UP_REQUIRED` responses via `onStepUpChallenge` and retries with the transport-bound
 * WebAuthn assertion via `callRpcWithStepUp`.
 *
 * Calls routed through `callRpcWithStepUp` unwrap the raw client unconditionally, and calls that
 * already supply `opts.stepUpAssertion` or invoke `stepup.challenge.mint` bypass interception so
 * `useStepUpRpc` and `<StepUpVerificationModal>` never double-prompt or recurse.
 */
export function createStepUpAwareClientProxy(
  rawClient: GoodVibesClient,
  onStepUpChallenge: StepUpChallengeHandler,
): GoodVibesClient {
  const underlying = unwrapStepUpRawClient(rawClient);

  const interceptedCall = async <TResult = unknown>(
    method: string,
    params?: unknown,
    idempotencyKeyOrOptions?: string | StepUpClientCallOptions,
    timeoutMs?: number,
  ): Promise<TResult> => {
    const optsObj = typeof idempotencyKeyOrOptions === 'object' && idempotencyKeyOrOptions !== null
      ? idempotencyKeyOrOptions
      : undefined;
    const idempotencyKey = typeof idempotencyKeyOrOptions === 'string'
      ? idempotencyKeyOrOptions
      : optsObj?.idempotencyKey;
    const effectiveTimeoutMs = optsObj?.timeoutMs ?? timeoutMs;
    const optionsWithAssertion: CallRpcWithStepUpOptions = {
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
      ...(optsObj?.signal ? { signal: optsObj.signal } : {}),
      ...(optsObj?.isShown ? { isShown: true } : {}),
    };
    const existingAssertion = typeof optsObj?.stepUpAssertion === 'string' && optsObj.stepUpAssertion.trim().length > 0
      ? optsObj.stepUpAssertion.trim()
      : undefined;

    if (existingAssertion) {
      const paramRecord = asRecord(params) ?? undefined;
      return callRpcWithStepUp<TResult>(underlying, method, paramRecord, existingAssertion, optionsWithAssertion);
    }

    if (method === 'stepup.challenge.mint') {
      return underlying.call<TResult>(method, params, idempotencyKeyOrOptions, timeoutMs);
    }

    try {
      return await underlying.call<TResult>(method, params, idempotencyKeyOrOptions, timeoutMs);
    } catch (err) {
      if (isStepUpCancelledError(err) || !isStepUpRequiredError(err)) {
        throw err;
      }
      const paramRecord = asRecord(params) ?? undefined;
      const paramSessionId = typeof paramRecord?.['sessionId'] === 'string' && paramRecord['sessionId'].trim().length > 0
        ? paramRecord['sessionId'].trim()
        : undefined;
      const binding = resolveStepUpRpcBinding(underlying, method, paramSessionId);
      const prompt = extractStepUpPrompt(err, {
        method: binding.method,
        path: binding.path,
        ...(binding.sessionId ? { sessionId: binding.sessionId } : {}),
      });
      if (!prompt) {
        throw err;
      }
      let retryCompleted = false;
      let retriedResult: TResult | undefined;
      let running: Promise<TResult> | undefined;

      const retryWithAssertion = async (assertionPayload: StepUpAssertionPayload, onRunning?: () => void): Promise<TResult> => {
        const encodedAssertion = encodeAssertionPayload(assertionPayload);
        if (!encodedAssertion) {
          throw new StepUpCancelledError();
        }
        const retry: Promise<TResult> = callRpcWithStepUp<TResult>(underlying, method, paramRecord, encodedAssertion, {
          ...optionsWithAssertion,
          ...(onRunning ? {
            onRunning: () => {
              running = retry;
              onRunning();
            },
          } : {}),
        });
        const result = await retry;
        retryCompleted = true;
        retriedResult = result;
        return result;
      };

      const assertionPayload = await onStepUpChallenge({
        client: underlying,
        method,
        ...(paramRecord !== undefined ? { params: paramRecord } : {}),
        prompt,
        binding,
        error: err,
        retryWithAssertion,
      });
      if (retryCompleted) {
        return retriedResult as TResult;
      }
      if (running) return running;
      if (assertionPayload === null || assertionPayload === undefined) {
        throw new StepUpCancelledError();
      }
      return retryWithAssertion(assertionPayload);
    }
  };

  const callOnce = <TResult = unknown>(...args: Parameters<typeof interceptedCall>): Promise<TResult> => {
    const [method, params, options] = args;
    const ask = (): Promise<TResult> => interceptedCall<TResult>(...args);
    return typeof options === 'object' && options.signal ? ask() : askOnce(underlying, method, params, ask);
  };

  const proxy = new Proxy(underlying, {
    get(target, prop) {
      if (prop === 'call') return callOnce;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  stepUpRawClientMap.set(proxy, underlying);
  return proxy;
}
