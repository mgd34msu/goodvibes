import {
  createBrowserKnowledgePlatform,
  KNOWLEDGE_BROWSER_ROUTES,
} from '@goodvibes/engine/platform/browser/knowledge';
import type { BrowserKnowledgeMethodId } from '@goodvibes/engine/platform/browser/knowledge';
import { WEBUI_METHOD_ROUTES } from '@goodvibes/engine/contracts/generated/webui-facade';
import { isRuntimeEventDomain } from '@goodvibes/engine/contracts';
import type {
  OperatorMethodId,
  OperatorMethodInput,
  OperatorMethodOutput,
  RuntimeEventDomain,
} from '@goodvibes/engine/contracts';
import { DecisionModelsDisabledError } from '@goodvibes/engine/platform/browser/decision-policy';
import {
  getClientLifetime,
  isClientLifetimeCurrent,
  isRouteAndLifetimeCurrent,
  subscribeClientLifetime,
  tokenStore,
} from '../client-lifetime';
import { getActiveRoute, routedFetch, subscribeActiveRoute } from '../relay-connection';
import { acceptOwnerApprovalAnswer, type AppliedAnswer } from '../owner-approval';
import { errorCode, isDefiniteRefusal } from '../errors';
import { browserDecisionPolicy } from '../decision-policy';
import { readClientCompatibilityFloor, recordObservedClientCompatibilityFloor } from '../client-compatibility';
import { randomUuid } from '../uuid';

/** Names an object type declares, leaving out an index signature such as the `[key: string]: unknown` the generated inputs carry. */
export type DeclaredKeys<T> = keyof { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] };
/** A session verb's input without `sessionId`, which the wrapper takes as its own argument. */
export type WithoutSessionId<T> = Pick<T, Exclude<DeclaredKeys<T>, 'sessionId'>>;
/** `Omit` that keeps the declared names of an open generated object (one with an index signature). */
export type OmitDeclared<T, K extends PropertyKey> = Pick<T, Exclude<DeclaredKeys<T>, K>>;

export const WEBUI_SURFACE_KIND = 'webui';
export const WEBUI_SURFACE_ID = 'goodvibes-webui';
// The daemon-served world is one origin: the web UI's own bundle and the API it calls
// are served by the same control-plane listener, whose default port is 3421. A browser
// context always has `window.location.origin`; the 3421 fallback below is reached only
// outside one (tests, SSR-style module evaluation).
const configuredBaseUrl: string | undefined = import.meta.env.VITE_GOODVIBES_BASE_URL;
export const GOODVIBES_BASE_URL = configuredBaseUrl && configuredBaseUrl.length > 0
  ? configuredBaseUrl
  : (typeof window === 'undefined' ? 'http://127.0.0.1:3421' : window.location.origin);

/** This build's own version (vite.config.ts's `define`, from package.json), for
 * comparison against a daemon-announced client-build floor, see client-compatibility.ts.
 * Undefined outside a Vite-built bundle (bun test, a bare module eval). */
export const WEBUI_VERSION: string | undefined = import.meta.env.VITE_WEBUI_VERSION;

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export type JsonRecord = Record<string, unknown>;

export interface RouteDefinition {
  method: HttpMethod;
  path: string;
}

export interface RequestOptions {
  /** Set only by a handler for an explicit owner gesture. */
  readonly explicitUserRequest?: boolean;
  /** Sent as the Idempotency-Key header: the same key on a repeat makes the daemon answer the first result instead of acting again. */
  readonly idempotencyKey?: string;
  method?: HttpMethod;
  body?: unknown;
  query?: JsonRecord;
  authenticated?: boolean;
  signal?: AbortSignal;
}

/**
 * The webui's transport layer is GENERATED, not hand-maintained. The mechanical facts,
 * which operator methods carry a plain-REST http binding, at what path, and which are
 * reachable only through the generic gateway-method invoke endpoint, come from the
 * contract-emitted facade artifact (@goodvibes/engine/contracts/generated/webui-facade):
 * WEBUI_METHOD_ROUTES (every REST-routed method id → route). The ergonomic layer below
 * (the platform.operator.* call shapes, error normalization, auth handling, and the
 * routedFetch relay integration) stays hand-written on top; every request and reply type
 * is the generated contract's.
 *
 * EXTRA_METHOD_ROUTES is DERIVED (buildExtraMethodRoutes): WEBUI_METHOD_ROUTES minus every
 * id the browser platform route maps already cover (those resolve natively through
 * scopedPlatform.operator.invoke, the no-route fall-through in invokeOperator below). No route
 * path or http method is written by hand here, the drift test in goodvibes.test.ts pins
 * this table against the generated artifact so a hand-written row can never shadow or
 * diverge from a generated one.
 *
 * The retirement invariant the previous hand-table documented still holds structurally:
 * sessions.get / steer / followUp / messages.* / inputs.* are covered by the browser platform
 * (SHARED_BROWSER_ROUTES) and so are subtracted out, they resolve natively, never through
 * a generated REST row (see goodvibes.test.ts's EXTRA_METHOD_ROUTES retirement suite).
 */

// The browser platform owns these routes natively (its SHARED_BROWSER_ROUTES ∪
// KNOWLEDGE_BROWSER_ROUTES maps, the set scopedPlatform is built from). invokeOperator must let
// them fall through to scopedPlatform.operator.invoke rather than shadow them with a generated
// REST row (the fall-through carries the scoped transport: relay, auth, observer, SSE).
// KNOWLEDGE_BROWSER_ROUTES is a public runtime export; SHARED_BROWSER_ROUTES is not, so its
// ids are listed here and pinned to the platform's own BrowserKnowledgeMethodId type by
// SHARED_COVERAGE_IS_COMPLETE below: a browser-covered method this list has not accounted
// for stops the build until the list is updated.
const SHARED_BROWSER_METHOD_IDS = [
  'accounts.snapshot',
  'control.auth.current',
  'control.auth.login',
  'control.snapshot',
  'control.status',
  'providers.get',
  'providers.list',
  'providers.usage.get',
  'sessions.create',
  'sessions.followUp',
  'sessions.get',
  'sessions.inputs.cancel',
  'sessions.inputs.list',
  'sessions.list',
  'sessions.messages.create',
  'sessions.messages.list',
  'sessions.steer',
] as const;

type BrowserCoveredMethodId =
  | (typeof SHARED_BROWSER_METHOD_IDS)[number]
  | Extract<keyof typeof KNOWLEDGE_BROWSER_ROUTES, string>;
// Compile-time half of the drift protection: fails to compile if BrowserKnowledgeMethodId
// (the platform's own SHARED ∪ KNOWLEDGE union) gains a member this module does not subtract,
// otherwise a generated REST row could silently shadow a natively-covered method.
const SHARED_COVERAGE_IS_COMPLETE: [BrowserKnowledgeMethodId] extends [BrowserCoveredMethodId] ? true : never = true;
void SHARED_COVERAGE_IS_COMPLETE;

/** The method ids the browser platform routes natively (scopedPlatform.operator.invoke). */
const BROWSER_COVERED_METHOD_IDS: ReadonlySet<string> = new Set<string>([
  ...SHARED_BROWSER_METHOD_IDS,
  ...Object.keys(KNOWLEDGE_BROWSER_ROUTES),
]);

function buildExtraMethodRoutes(): Record<string, RouteDefinition | undefined> {
  const table: Record<string, RouteDefinition> = Object.create(null);
  for (const [methodId, def] of Object.entries(WEBUI_METHOD_ROUTES)) {
    if (BROWSER_COVERED_METHOD_IDS.has(methodId)) continue;
    table[methodId] = { method: def.method, path: def.path };
  }
  return table;
}

export const EXTRA_METHOD_ROUTES: Record<string, RouteDefinition | undefined> = buildExtraMethodRoutes();

export function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

export async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * The daemon's own words about an HTTP failure (category, hint, recoverable,
 * retryAfterMs) lifted onto the thrown error, where formatError reads them. A body
 * category never decides the two answers the app keys off: only a 401 is
 * 'authentication' and only a transport failure is 'network'. A relay step-up 401
 * (`code: 'STEP_UP_REQUIRED'`) is its own category: the change needs a passkey, the
 * session did not expire.
 */
export function daemonErrorFields(status: number, body: unknown): { category: string; hint?: string; recoverable?: boolean; retryAfterMs?: number } {
  const record = asRecord(body);
  const bodyCategory = typeof record.category === 'string' ? record.category.trim() : '';
  const category = status === 401
    ? record.code === 'STEP_UP_REQUIRED' ? 'step-up' : 'authentication'
    : bodyCategory && bodyCategory !== 'authentication' && bodyCategory !== 'network' ? bodyCategory : 'service';
  return {
    category,
    ...(typeof record.hint === 'string' && record.hint.trim() ? { hint: record.hint } : {}),
    ...(typeof record.recoverable === 'boolean' ? { recoverable: record.recoverable } : {}),
    ...(typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs) ? { retryAfterMs: record.retryAfterMs } : {}),
  };
}

export function buildUrl(path: string, query?: JsonRecord): string {
  const url = new URL(path, `${GOODVIBES_BASE_URL.replace(/\/+$/, '')}/`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null && item !== '') {
          url.searchParams.append(key, String(item));
        }
      }
    } else if (typeof value === 'object') {
      url.searchParams.set(key, JSON.stringify(value));
    } else {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- value is not an object (handled above), array (handled above), null/undefined/'' (skipped above)
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

async function authHeaders(): Promise<Record<string, string>> {
  const token = await tokenStore.getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * The project the person chose (place-project.ts), sent with every call as the call context's project
 * (`x-goodvibes-project`, as a terminal program sends its folder): the daemon never takes its own folder for a call
 * that names none, so a place, an action sheet, a chat, a piece of work or a session read is for the chosen project.
 */
let callProject: string | undefined;
/** The open chat's project: while a chat is open, every call names it, whatever the places have chosen. */
let chatProject: string | undefined;
let callEveryProject = false;
/** A chat is open (or a new one is being started) that works in no project yet: its calls name none. */
let chatWithoutProject = false;

/** Set by the project chooser whenever the project in use changes ("Every project" names none). */
export function setCallProject(project: string | undefined): void {
  callProject = project?.startsWith('/') ? project : undefined;
  // The chooser's "Every project" (place-project.ts EVERY_PROJECT): no project named, every project's memory asked for.
  callEveryProject = project === '*every-project*';
}

/** A memory read's filter: every project's when the owner chose "Every project" and no chat is open. */
export function withEveryProject<T extends object>(input: T): T {
  return callEveryProject && !chatProject && !chatWithoutProject && !('project' in input) ? { ...input, everyProject: true } : input;
}

/**
 * Set by the chat view while a chat is open, and cleared when it closes. `open` with no project: the chat has none yet
 * (started with "No project", its own project made when the owner's first message needs one), so calls made from it
 * name no project rather than the places' choice.
 */
export function setChatCallProject(project: string | undefined, open = false): void {
  chatProject = project?.startsWith('/') ? project : undefined;
  chatWithoutProject = open && chatProject === undefined;
}

const clearChatCallProject = (): void => {
  chatProject = undefined;
  chatWithoutProject = false;
};
subscribeClientLifetime(clearChatCallProject);
subscribeActiveRoute(clearChatCallProject);

/** The open chat's project, if a chat is open. */
export function chatCallProject(): string | undefined {
  return chatProject;
}

/** The project every call names now: the open chat's, none for a chat with none yet, else the places' choice. */
function effectiveCallProject(): string | undefined {
  return chatProject ?? (chatWithoutProject ? undefined : callProject);
}

const WEBUI_STARTED_AT = String(Date.now());
const SAFE_WEBUI_HOST_RE = /^[A-Za-z0-9:][A-Za-z0-9._:-]{0,252}$/;

/** Normalize a browser location hostname (stripping IPv6 `[...]` brackets) for the client-host header. */
export function normalizeWebuiClientHost(rawHostname: string | undefined): string | undefined {
  if (typeof rawHostname !== 'string') return undefined;
  const trimmed = rawHostname.trim();
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1).trim() : trimmed;
  return unwrapped && SAFE_WEBUI_HOST_RE.test(unwrapped) ? unwrapped : undefined;
}

function webuiOriginHeaders(): Record<string, string> {
  const host = normalizeWebuiClientHost(typeof window !== 'undefined' ? window.location?.hostname : undefined);
  return {
    'x-goodvibes-client-program': 'webui',
    ...(host ? { 'x-goodvibes-client-host': host } : {}),
    'x-goodvibes-client-started-at': WEBUI_STARTED_AT,
  };
}

function callContextHeaders(): Record<string, string> {
  const project = effectiveCallProject();
  return {
    ...webuiOriginHeaders(),
    ...(project ? { 'x-goodvibes-project': encodeURIComponent(project) } : {}),
  };
}

/** routedFetch with client-origin headers and the call context's project added (the SDK's every operator call goes through it). */
const projectRoutedFetch: typeof fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  for (const [name, value] of Object.entries(webuiOriginHeaders())) {
    if (!headers.has(name)) headers.set(name, value);
  }
  const project = effectiveCallProject();
  if (project && !headers.has('x-goodvibes-project')) headers.set('x-goodvibes-project', encodeURIComponent(project));
  return routedFetch(input, { ...(init ?? {}), headers });
}, { preconnect: routedFetch.preconnect });

/**
 * Explicit capped-exponential reconnect policy for every SSE consumer. Without it the
 * platform falls back to its own defaults and a dropped stream can appear "live"; with it a
 * dropped stream reconnects with backoff and, once attempts are exhausted, degrades to
 * the honest "SSE error/off" strip state and the 15s health-probe fallback.
 */
export const DEFAULT_SSE_RECONNECT = {
  enabled: true,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  backoffFactor: 2,
  maxAttempts: 10,
} as const;

export const scopedPlatform = createBrowserKnowledgePlatform({
  baseUrl: GOODVIBES_BASE_URL,
  tokenStore,
  // routedFetch (lib/relay-connection.ts) is the plain global fetch whenever no relay
  // pairing exists or the direct path is reachable, this is a no-op for the common
  // LAN/co-located case. It only diverts to the relay-tunneled fetch once
  // useDaemonHealth's probe has determined the direct path is genuinely down AND a
  // relay pairing is stored. Stream requests are tunnelled too (the relay carries event
  // streams now), and a mutating call gated by the daemon's step-up requirement triggers
  // the inline passkey ceremony and is retried with the assertion attached (see that
  // file's header). Every call carries the project the person chose (`projectRoutedFetch`).
  fetch: projectRoutedFetch,
  realtime: {
    sseReconnect: DEFAULT_SSE_RECONNECT,
  },
});

export type RawStreamHandlers = Parameters<typeof scopedPlatform.streams.open>[1];
export type RawStreamOptions = Parameters<typeof scopedPlatform.streams.open>[2];

export async function requestJson<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
  const startRoute = getActiveRoute();
  const failureLifetime = getClientLifetime();
  const lifetime = options.signal ? getClientLifetime() : undefined;
  const check = () => {
    options.signal?.throwIfAborted();
    if (lifetime && !isClientLifetimeCurrent(lifetime)) throw new DOMException('Request identity changed', 'AbortError');
  };
  check();
  const method = options.method ?? 'GET';
  const headers: HeadersInit = {
    ...(options.authenticated === false ? {} : { ...(await authHeaders()), ...callContextHeaders() }),
    ...(method === 'GET' || options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(options.explicitUserRequest === true ? { 'x-goodvibes-explicit-user-request': 'true' } : {}),
    ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
  };
  const url = buildUrl(path, options.query);
  check();
  if (getActiveRoute() !== startRoute) throw new DOMException('Connection route changed', 'AbortError');
  // routedFetch (not the bare global fetch) so REST-routed methods traverse the relay when
  // the active route is relay, otherwise a mutating call (permission respond, session
  // control) would hit an unreachable direct URL over relay and never reach the daemon's
  // step-up gate. On the direct/LAN route routedFetch IS the plain global fetch (no change).
  const response = await routedFetch(url, {
    method,
    credentials: 'include',
    headers,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(method === 'GET' || options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  check();
  // Every response, success or failure, is a chance to learn the daemon's current
  // client-build floor (see client-compatibility.ts), recorded here rather than only
  // on one dedicated probe, since this is the one HTTP helper nearly every operator
  // call passes through.
  if (isRouteAndLifetimeCurrent(failureLifetime, startRoute)) {
    recordObservedClientCompatibilityFloor(readClientCompatibilityFloor(response.headers));
    if (options.authenticated !== false) browserDecisionPolicy.observe(response.headers);
  }
  const body = await readJson(response);
  check();
  if (!response.ok) {
    const error = Object.assign(new Error(`${method} ${path} failed: ${response.status} ${response.statusText}`.trim()), {
      status: response.status,
      url,
      method,
      body,
      ...daemonErrorFields(response.status, body),
    });
    throw error;
  }
  return body as T;
}

/**
 * requestStream, a POST whose SUCCESS body is raw bytes, not JSON (voice.tts.stream
 * returns streamed audio). Returns the live Response so the caller can read
 * arrayBuffer()/body without this helper eagerly draining it. On a non-2xx it drains and
 * throws the SAME error shape requestJson does (status/category), so the TTS request
 * policy's transient-429 detection (src/lib/voice/request-policy.ts keys off `status`)
 * works identically on both paths.
 */
export async function requestStream(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  const startRoute = getActiveRoute();
  const startLifetime = getClientLifetime();
  signal?.throwIfAborted();
  // Accept names audio so a relay-routed request opens a streamed answer and playback
  // starts with the first bytes, rather than after the whole clip is buffered.
  const headers: HeadersInit = { ...(await authHeaders()), ...webuiOriginHeaders(), 'Content-Type': 'application/json', Accept: 'audio/*, application/json' };
  signal?.throwIfAborted();
  if (!isRouteAndLifetimeCurrent(startLifetime, startRoute)) throw new DOMException('Request identity or route changed', 'AbortError');
  const url = buildUrl(path);
  const contextController = new AbortController();
  const onContextChange = () => {
    if (!isRouteAndLifetimeCurrent(startLifetime, startRoute)) {
      contextController.abort(new DOMException('Request identity or route changed', 'AbortError'));
    }
  };
  const unsubLifetime = signal ? subscribeClientLifetime(onContextChange) : undefined;
  const unsubRoute = signal ? subscribeActiveRoute(onContextChange) : undefined;
  const fetchSignal = signal
    ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, contextController.signal]) : signal)
    : undefined;
  try {
    if (signal) onContextChange();
    // routedFetch so this streamed POST also traverses the relay when routed (see requestJson).
    const response = await routedFetch(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(body),
      ...(fetchSignal === undefined ? {} : { signal: fetchSignal }),
    });
    if (signal && !isRouteAndLifetimeCurrent(startLifetime, startRoute)) {
      void response.body?.cancel().catch(() => undefined);
      throw new DOMException('Request identity or route changed', 'AbortError');
    }
    if (isRouteAndLifetimeCurrent(startLifetime, startRoute)) {
      recordObservedClientCompatibilityFloor(readClientCompatibilityFloor(response.headers));
    }
    if (!response.ok) {
      const errBody = await readJson(response).catch(() => null);
      const method: HttpMethod = 'POST';
      throw Object.assign(new Error(`POST ${path} failed: ${response.status} ${response.statusText}`.trim()), {
        status: response.status,
        url,
        method,
        body: errBody,
        ...daemonErrorFields(response.status, errBody),
      });
    }
    return response;
  } finally {
    unsubLifetime?.();
    unsubRoute?.();
  }
}

export function interpolateRoute(route: RouteDefinition, input: unknown): { path: string; rest: JsonRecord } {
  const record = asRecord(input);
  const consumed = new Set<string>();
  const path = route.path.replace(/\{([^}]+)\}/g, (_match, key: string) => {
    const value = record[key];
    if (value === undefined || value === null || value === '') throw new Error(`Missing route parameter: ${key}`);
    consumed.add(key);
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- value is a non-null, non-undefined, non-empty string URL param; the throw guard above rejects undefined/null/'' but does not exclude objects, so String() may yield "[object Object]" for non-primitive route values
    return encodeURIComponent(String(value));
  });
  const rest = Object.fromEntries(Object.entries(record).filter(([key, value]) => !consumed.has(key) && value !== undefined));
  return { path, rest };
}

/**
 * True when a method resolves via a hand-written EXTRA_METHOD_ROUTES row rather than
 * natively through scopedPlatform.operator.invoke. Exported so the retirement contract is
 * test-enforced: sessions.get/steer/followUp must be native (false); sessions.close /
 * reopen must still be table-routed (true).
 */
export function isExtraRoutedMethod(methodId: string): boolean {
  return Object.hasOwn(EXTRA_METHOD_ROUTES, methodId) && Boolean(EXTRA_METHOD_ROUTES[methodId]);
}

/**
 * The resolved REST route for a table-routed method id, or undefined when the method falls
 * through to the browser platform / generic invoke path. Exported for the drift test that pins
 * this derived table against the generated WEBUI_METHOD_ROUTES artifact, proving no
 * hand-written row shadows or diverges from a generated one.
 */
export function webuiRouteFor(methodId: string): RouteDefinition | undefined {
  return Object.hasOwn(EXTRA_METHOD_ROUTES, methodId) ? EXTRA_METHOD_ROUTES[methodId] : undefined;
}

/** The writes the daemon can put to the owner instead of applying (see lib/owner-approval.ts). */
const OWNER_APPROVAL_WRITES: ReadonlySet<string> = new Set(['config.set', 'config.setMany', 'config.reset', 'sessions.permissionMode.set']);

/**
 * Every method this page sends that changes something is the person's own request: the page changes nothing by itself
 * (its effects, queries and timers only read: the 2026-11-26 audit of every call the web UI makes with no press). The
 * daemon runs an act it decides for the owner at once only on their own press in their own program (their sign-in), so a
 * change sent without the claim would be put to them as if someone else had asked. A read sent with it changes nothing.
 */
const PERSONS_REQUEST_HEADERS: Readonly<Record<string, string>> = { 'x-goodvibes-explicit-user-request': 'true' };

/**
 * invokeGatewayMethod, typed direct call to the generic invoke-by-id endpoint
 * (POST /api/control-plane/methods/{methodId}/invoke).
 *
 * WHY THIS EXISTS: fleet.*, checkpoints.*, push.*, pairing.* and the other ws-only verbs
 * have NO `http` route binding, so they are reachable ONLY through this generic invoke
 * mechanism, not through scopedPlatform.operator.invoke (fixed browser route tables) and
 * not through EXTRA_METHOD_ROUTES (REST routes only).
 *
 * `body` is the contract's input for the id and the reply defaults to its output, so a
 * catalog change to any of these verbs fails this app's compile. Keep the wrappers'
 * parameter types as aliases of the contract (contract-bridge-types.ts does), so a newly
 * required field arrives through them instead of being hidden by a hand-written copy.
 */
export async function invokeGatewayMethod<TMethodId extends OperatorMethodId, TOutput = OperatorMethodOutput<TMethodId>>(
  methodId: TMethodId,
  body?: OperatorMethodInput<TMethodId>,
  signal?: AbortSignal,
  idempotencyKey?: string,
): Promise<TOutput> {
  return requestJson<TOutput>(`/api/control-plane/methods/${methodId}/invoke`, {
    method: 'POST',
    body: { body: body ?? {} },
    signal,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    // The person's own request (PERSONS_REQUEST_HEADERS): this page sends no change by itself.
    explicitUserRequest: true,
  });
}

async function invokeOperatorOnce(methodId: string, input?: unknown, signal?: AbortSignal, idempotencyKey?: string): Promise<unknown> {
  const keyed = idempotencyKey ? { idempotencyKey } : {};
  const route = Object.hasOwn(EXTRA_METHOD_ROUTES, methodId) ? EXTRA_METHOD_ROUTES[methodId] : undefined;
  if (!route) {
    // A method with no REST binding that the browser platform does not route either
    // (inbox.list, inbox.answer, update.status, update.check) is reachable only through
    // the generic method invoke; handing it to scopedPlatform would refuse it in the
    // browser and no request would ever leave.
    if (!BROWSER_COVERED_METHOD_IDS.has(methodId)) {
      return invokeGatewayMethod(methodId as OperatorMethodId, input as OperatorMethodInput<OperatorMethodId>, signal, idempotencyKey);
    }
    // Every methodId that reaches this point is a member of BrowserKnowledgeMethodId
    // (SHARED_BROWSER_ROUTES ∪ KNOWLEDGE_BROWSER_ROUTES), a runtime invariant the type
    // system cannot see through a string-keyed table lookup.
    return scopedPlatform.operator.invoke(
      methodId as BrowserKnowledgeMethodId,
      input as OperatorMethodInput<BrowserKnowledgeMethodId>,
      { signal, ...keyed, headers: PERSONS_REQUEST_HEADERS },
    );
  }
  const { path, rest } = interpolateRoute(route, input);
  if (route.method === 'GET') return requestJson(path, { method: route.method, query: rest, signal });
  if (route.method === 'DELETE' && !Object.keys(rest).length) return requestJson(path, { method: route.method, signal, ...keyed, explicitUserRequest: true });
  return requestJson(path, { method: route.method, body: rest, signal, ...keyed, explicitUserRequest: true });
}

/**
 * invokeOperator, the single dispatcher for every operator method id, contract-typed.
 *
 * The `input` parameter is typed `OperatorMethodInput<TMethodId>` directly, so a contract
 * change to any verb fails this app's compile instead of reaching the daemon as a stale
 * body. A write the daemon put to the owner rejects (lib/owner-approval.ts), so the
 * pending answer is not part of the reply type. `TOutput` may be overridden only to
 * narrow the reply a view reads.
 */
export async function invokeOperator<
  TMethodId extends OperatorMethodId,
  TOutput = AppliedAnswer<OperatorMethodOutput<TMethodId>>,
>(methodId: TMethodId, input?: OperatorMethodInput<TMethodId>, signal?: AbortSignal, idempotencyKey?: string): Promise<TOutput>;
export async function invokeOperator(methodId: string, input?: unknown, signal?: AbortSignal, idempotencyKey?: string): Promise<unknown> {
  const startLifetime = getClientLifetime();
  const startRoute = getActiveRoute();
  const answer = await invokeOperatorOnce(methodId, input, signal, idempotencyKey);
  // A loosening change asked from a token minted for automation is put to the
  // owner (202 OWNER_APPROVAL_PENDING): it is shown as waiting for them, never as saved.
  if (OWNER_APPROVAL_WRITES.has(methodId)) {
    if (!isRouteAndLifetimeCurrent(startLifetime, startRoute)) {
      throw new DOMException('Request identity or route changed', 'AbortError');
    }
    return acceptOwnerApprovalAnswer(answer);
  }
  return answer;
}

/**
 * An operator method the owner ran by pressing a sheet's button (a slash
 * command action drawn from lib/generated/command-actions.ts), so it carries
 * the explicit-user-request claim the payment and grant handlers require. By
 * the method's REST route when it has one, else through the generic method
 * invoke (a method newer than the generated routes goes there too). A method
 * the browser platform routes itself (sessions.*, accounts.snapshot) goes
 * there; none of those reads the claim.
 */
export async function invokeOwnerMethod(methodId: string, input: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
  const route = Object.hasOwn(EXTRA_METHOD_ROUTES, methodId) ? EXTRA_METHOD_ROUTES[methodId] : undefined;
  if (route) {
    const { path, rest } = interpolateRoute(route, input);
    if (route.method === 'GET') return requestJson(path, { method: route.method, query: rest, signal });
    if (route.method === 'DELETE' && !Object.keys(rest).length) return requestJson(path, { method: route.method, signal, explicitUserRequest: true });
    return requestJson(path, { method: route.method, body: rest, signal, explicitUserRequest: true });
  }
  if (BROWSER_COVERED_METHOD_IDS.has(methodId)) return invokeOperator(methodId as OperatorMethodId, input as OperatorMethodInput<OperatorMethodId>, signal);
  return requestJson(`/api/control-plane/methods/${methodId}/invoke`, { method: 'POST', body: { body: input }, signal, explicitUserRequest: true });
}

/**
 * An operator method through the generic method invoke only (never its REST route), as the owner's own request: for
 * a read whose input the REST route does not carry (a list bound to a project, `worktrees.snapshot { project }`).
 */
export async function invokeThroughMethod(methodId: string, input: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
  return requestJson(`/api/control-plane/methods/${methodId}/invoke`, { method: 'POST', body: { body: input }, signal, explicitUserRequest: true });
}

/**
 * The operation key of one thing a person asked for (a draft to save, a chat to
 * start, a check-in to run): made when the form or bubble is made and sent as
 * the Idempotency-Key of every press of the same input, so a press repeated
 * after a lost answer gets the first answer instead of acting twice. A success or a definite
 * refusal (isDefiniteRefusal) ends the intent: the next press is a new request.
 * An outcome that is not known (no answer, a 5xx, the key still in flight or
 * its first run's outcome unknown) keeps the key, so pressing again cannot do
 * the thing a second time.
 */
export class IntentKey {
  #key = newIntentKey();
  #input: string | undefined;

  /** The key to send with this press of `input`; a press with different input is a new request with a new key. */
  keyFor(input: unknown): string {
    const seen = JSON.stringify(input);
    if (seen !== this.#input) {
      if (this.#input !== undefined) this.#key = newIntentKey();
      this.#input = seen;
    }
    return this.#key;
  }

  /** After a press: `error` undefined for success. */
  settle(error?: unknown): void {
    if (error === undefined || isPressRefused(error)) {
      this.#key = newIntentKey();
      this.#input = undefined;
    }
  }
}

/** Refusals that say the first request under the key may still act or may have acted: the key is kept. */
const KEEPS_INTENT_KEY: ReadonlySet<string> = new Set(['IDEMPOTENCY_KEY_IN_FLIGHT', 'IDEMPOTENCY_OUTCOME_UNKNOWN']);

function newIntentKey(): string {
  return `webui:${randomUuid()}`;
}

/**
 * Whether a failed press was refused, so nothing was done: only then does the
 * person read "failed". Otherwise the press may have been done, and the same
 * key on the next press keeps it from being done twice.
 */
export function isPressRefused(error: unknown): boolean {
  return isDefiniteRefusal(error) && !KEEPS_INTENT_KEY.has(errorCode(error));
}

/** What the person reads when a press is not {@link isPressRefused}. */
export const MAY_HAVE_BEEN_DONE = 'The answer did not arrive, so this may have been done; pressing again with the same input will not repeat it.';

/** Direct authenticated, cancellable call to the generated judgment route. */
export async function readBrowserDecisionPolicy(signal: AbortSignal) {
  signal.throwIfAborted();
  const startLifetime = getClientLifetime();
  const startRoute = getActiveRoute();
  if (!browserDecisionPolicy.snapshot()) {
    const status = WEBUI_METHOD_ROUTES['control.status'];
    await requestJson(status.path, { signal });
    signal.throwIfAborted();
    if (!isRouteAndLifetimeCurrent(startLifetime, startRoute)) {
      throw new DOMException('Connection changed while reading decision-model policy', 'AbortError');
    }
  }
  const state = browserDecisionPolicy.snapshot();
  if (!state) throw new Error('The daemon did not report its decision-model policy.');
  return state;
}

export async function runBrowserJudgment(
  input: OperatorMethodInput<'judgment.battery.run'>,
  signal: AbortSignal,
): Promise<OperatorMethodOutput<'judgment.battery.run'>> {
  const policy = await readBrowserDecisionPolicy(signal);
  if (policy.operation === 'no-decision-model') throw new DecisionModelsDisabledError(input.battery);
  const route = webuiRouteFor('judgment.battery.run');
  if (route?.method !== 'POST') throw new Error('Command judgment is unavailable.');
  try { return await requestJson(route.path, { method: route.method, body: input, signal }); }
  catch (error) {
    signal.throwIfAborted();
    const code = asRecord(asRecord(asRecord(error).body).error).code;
    if (code === 'JUDGMENT_NO_DECISION_MODEL') throw new DecisionModelsDisabledError(input.battery);
    throw error;
  }
}

export function isRuntimeDomain(value: string): value is RuntimeEventDomain {
  return isRuntimeEventDomain(value);
}

export const realtimeClient = {
  // Errors belong to this fresh event bus, alongside its listeners and closer.
  // Keep the native platform in charge of authentication, resumption and reconnect.
  viaSse: (options?: {
    readonly signal?: AbortSignal | undefined;
    readonly onError?: ((error: unknown) => void) | undefined;
  }) => {
    const lifetime = getClientLifetime();
    const startRoute = getActiveRoute();
    const callerSignal = options?.signal;
    const onError = options?.onError;
    return createBrowserKnowledgePlatform({
      baseUrl: GOODVIBES_BASE_URL,
      tokenStore,
      fetch: routedFetch,
      realtime: {
        sseReconnect: DEFAULT_SSE_RECONNECT,
        onError: (error) => {
          if (!callerSignal?.aborted && isRouteAndLifetimeCurrent(lifetime, startRoute)) onError?.(error);
        },
      },
    }).realtime.viaSse({ signal: callerSignal });
  },
};

// Raw event stream escape hatch. The scoped viaSse() per-domain filter DROPS the
// un-domained `session-update` wire event (browser-scoped.ts), so session liveness
// must be consumed off the raw control-plane stream instead. Kept confined to
// useSessionRealtime; the rest of the app uses the typed viaSse facade above.
export const streamsClient = {
  open: (
    pathOrUrl: string,
    handlers: RawStreamHandlers,
    options?: RawStreamOptions,
  ) => scopedPlatform.streams.open(pathOrUrl, handlers, options),
};

export const artifactsClient = {
  ...scopedPlatform.artifacts,
  // An upload is one intent: the same key on a resend stores the file once (artifacts.create takes an Idempotency-Key).
  create: (input: OperatorMethodInput<'artifacts.create'>, idempotencyKey?: string, signal?: AbortSignal) =>
    invokeOperator('artifacts.create', input, signal, idempotencyKey),
};
