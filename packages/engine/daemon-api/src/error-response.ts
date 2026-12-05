import {
  categoryDependsOnWording,
  categoryForCode,
  categoryForStatus,
  classifyFailure,
  type DaemonErrorCategory,
  type DaemonErrorSource,
  type FailureConclusions,
  GoodVibesError,
  isStructuredDaemonErrorBody,
  readFailure,
  readNextSteps,
  settleCategory,
  statedRetryable,
  structuredTransience,
  type StructuredDaemonErrorBody,
} from '@goodvibes/engine/errors';
import { missingScopes } from './scope-helpers.js';

/** Options for `jsonErrorResponse` and `buildErrorResponseBody`. */
export interface JsonErrorResponseOptions {
  /** HTTP status code for the response (defaults to `500` or the error's own status). */
  readonly status?: number | undefined;
  /** Human-readable message to use when the error object carries no message. */
  readonly fallbackMessage?: string | undefined;
  /** Override or supply the `source` field on the structured error body. */
  readonly source?: DaemonErrorSource | undefined;
  /**
   * when false (default), internal pipeline fields (`provider`,
   * `operation`, `phase`, `providerCode`, `providerType`) are stripped from
   * the wire body to prevent information disclosure to unprivileged clients.
   * Pass `true` only for admin/operator-authenticated callers.
   */
  readonly isPrivileged?: boolean | undefined;
  /**
   * What Jev read in the error's wording. Without it the category comes from
   * structure alone; {@link readErrorResponseBody} supplies it.
   */
  readonly failure?: FailureConclusions | undefined;
  /** Optional extra HTTP headers to attach to the JSON error response (e.g. `WWW-Authenticate`). */
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

interface StructuredErrorLike {
  readonly message: string;
  readonly code?: string | undefined;
  readonly recoverable?: boolean | undefined;
  readonly status?: number | undefined;
  readonly statusCode?: number | undefined;
  readonly hint?: string | undefined;
  readonly guidance?: string | undefined;
  readonly state?: unknown;
  readonly next?: unknown;
  readonly source?: string | undefined;
  readonly category?: string | undefined;
  readonly provider?: string | undefined;
  readonly operation?: string | undefined;
  readonly phase?: string | undefined;
  readonly requestId?: string | undefined;
  readonly providerCode?: string | undefined;
  readonly providerType?: string | undefined;
  readonly retryAfterMs?: number | undefined;
}

interface ErrorPropertyLike {
  readonly error: string;
  readonly code?: string | undefined;
  readonly recoverable?: boolean | undefined;
  readonly status?: number | undefined;
  readonly statusCode?: number | undefined;
  readonly hint?: string | undefined;
  readonly guidance?: string | undefined;
  readonly state?: unknown;
  readonly next?: unknown;
  readonly source?: string | undefined;
  readonly category?: string | undefined;
  readonly provider?: string | undefined;
  readonly operation?: string | undefined;
  readonly phase?: string | undefined;
  readonly requestId?: string | undefined;
  readonly providerCode?: string | undefined;
  readonly providerType?: string | undefined;
  readonly retryAfterMs?: number | undefined;
}

function normalizeCategory(value: string | undefined): DaemonErrorCategory | undefined {
  return value === 'authentication'
    || value === 'authorization'
    || value === 'billing'
    || value === 'rate_limit'
    || value === 'timeout'
    || value === 'network'
    || value === 'bad_request'
    || value === 'not_found'
    || value === 'permission'
    || value === 'tool'
    || value === 'config'
    || value === 'protocol'
    || value === 'service'
    || value === 'internal'
    || value === 'unknown'
    ? value
    : undefined;
}

function normalizeSource(value: string | undefined): DaemonErrorSource | undefined {
  return value === 'provider'
    || value === 'tool'
    || value === 'transport'
    || value === 'config'
    || value === 'permission'
    || value === 'runtime'
    || value === 'render'
    || value === 'acp'
    || value === 'unknown'
    ? value
    : undefined;
}

function readMessage(error: unknown, fallbackMessage?: string): string {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (error && typeof error === 'object' && typeof (error as { error?: unknown }).error === 'string') {
    return ((error as { error: string }).error).trim();
  }
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return ((error as { message: string }).message).trim();
  }
  return fallbackMessage ?? 'Unexpected error';
}

/**
 * The category structure fixes: an explicit category, the HTTP status, a
 * structured errno code, or a message that is exactly an errno code, then
 * the rest of the failure table (an errno code on the cause, a timeout or
 * abort class). 400 and 429 stay provisional: providers report a
 * spent account under both, and `rate_limit` reads as retryable, so a caller
 * would wait out a condition that never clears. Whether one is really billing
 * is read from the wording (see settleCategory in the errors package).
 */
function fixedCategory(
  explicit: DaemonErrorCategory | undefined,
  status: number | undefined,
  code: string | undefined,
  message: string,
  error?: unknown,
): DaemonErrorCategory | undefined {
  const fixed = (explicit === 'unknown' ? undefined : explicit)
    ?? categoryForStatus(status) ?? categoryForCode(code) ?? categoryForCode(message);
  if (fixed !== undefined) return fixed;
  const classified = classifyFailure(error)?.category;
  return classified === undefined || classified === 'unknown' ? explicit : classified;
}

/** The refusal fields an error carries: `state`, and `next` with `next[0]` as the hint when the error names none. */
function refusalFields(error: { readonly state?: unknown; readonly next?: unknown }): { readonly state?: string; readonly next?: readonly string[] } {
  const state = readStringProperty(error.state);
  const next = readNextSteps(error.next);
  return { ...(state !== undefined ? { state } : {}), ...(next !== undefined ? { next } : {}) };
}

/**
 * Whether the error says a model provider produced it. The inferred hints
 * below describe a provider (its credentials, its model ids, its outages),
 * so only such an error gets one; the daemon's own 401, 403 or 500 keeps its
 * own message and hint and is never told to switch providers. A network or
 * protocol failure gets its hint whoever raised it: it is about the
 * connection, not about a provider.
 */
function isProviderAttributed(fields: {
  readonly source?: string | undefined;
  readonly provider?: string | undefined;
  readonly providerCode?: string | undefined;
  readonly providerType?: string | undefined;
}): boolean {
  return fields.source === 'provider'
    || fields.provider !== undefined
    || fields.providerCode !== undefined
    || fields.providerType !== undefined;
}

/**
 * A 400-class provider refusal whose code (or Jev's reading) names a cause other than the request's shape gets the
 * words for that cause, never "Check model id, parameters, message format, and tool schema". Kept in step with
 * guidanceForProviderCode in platform types/errors.ts.
 */
function namedCauseHint(providerCode: string | undefined, contextExceeded: boolean): string | undefined {
  if (contextExceeded || providerCode === 'context_length_exceeded' || providerCode === 'request_too_large' || providerCode === 'string_above_max_length') {
    return 'The conversation is too long for this model. Shorten it with "Compact the conversation now" in This conversation (or /compact), then send again; or start a fresh conversation.';
  }
  if (providerCode === 'content_filter' || providerCode === 'content_policy_violation') {
    return 'The provider\'s content filter refused this request. Rephrase what was asked, or choose another model.';
  }
  if (providerCode === 'model_not_found') return 'The provider does not have this model. Check the model id and the provider it is chosen from.';
  return undefined;
}

function inferHint(
  category: DaemonErrorCategory,
  status: number | undefined,
  providerAttributed: boolean,
  providerCode?: string | undefined,
  contextExceeded = false,
): string | undefined {
  if (!providerAttributed && category !== 'network' && category !== 'protocol') return undefined;
  if (category === 'bad_request' || category === 'not_found') {
    const named = namedCauseHint(providerCode, contextExceeded);
    if (named !== undefined) return named;
  }
  switch (category) {
    case 'rate_limit':
      return 'The caller may retry automatically. If this persists, wait, lower request volume, or switch models/providers.';
    case 'authentication':
      return 'The provider rejected authentication. Possible causes include invalid or expired credentials, missing account/session state, account restrictions, or the wrong provider/endpoint receiving the request.';
    case 'authorization':
      return 'Possible causes include missing model access, account permissions, safety/policy restrictions, or provider routing to a service that does not expose this model.';
    case 'billing':
      return 'Check credits, subscription status, usage limits, or account entitlements.';
    case 'timeout':
      return 'Check network stability, provider latency, and request size.';
    case 'network':
      return 'Check connectivity, DNS, TLS certificates, base URL, or any local proxy/tunnel.';
    case 'bad_request':
      return 'Check model id, parameters, message format, and tool schema.';
    case 'not_found':
      return 'Check model id, provider selection, and API path.';
    case 'protocol':
      return 'Check upstream protocol support, streaming mode, and transport stability.';
    case 'service':
      return status === 503
        ? 'The provider is temporarily unavailable. Retry shortly or switch providers if the issue persists.'
        : 'The provider returned a server-side failure. Retry shortly or switch providers if the issue persists.';
    default:
      return undefined;
  }
}

function buildSummary(
  message: string,
  metadata: {
    readonly requestId?: string | undefined;
    readonly providerCode?: string | undefined;
    readonly phase?: string | undefined;
  },
): string {
  const tags: string[] = [];
  if (metadata.phase && !message.toLowerCase().includes(metadata.phase.toLowerCase())) tags.push(`phase=${metadata.phase}`);
  if (metadata.providerCode && !message.includes(metadata.providerCode)) tags.push(`code=${metadata.providerCode}`);
  if (metadata.requestId && !message.includes(metadata.requestId)) tags.push(`request_id=${metadata.requestId}`);
  return tags.length > 0 ? `${message} (${tags.join(', ')})` : message;
}

function isStructuredErrorLike(error: unknown): error is StructuredErrorLike {
  return Boolean(
    error
    && typeof error === 'object'
    && typeof (error as { message?: unknown }).message === 'string'
    && (
      typeof (error as { code?: unknown }).code === 'string'
      || typeof (error as { status?: unknown }).status === 'number'
      || typeof (error as { statusCode?: unknown }).statusCode === 'number'
      || typeof (error as { guidance?: unknown }).guidance === 'string'
      || typeof (error as { hint?: unknown }).hint === 'string'
      || typeof (error as { provider?: unknown }).provider === 'string'
      || typeof (error as { source?: unknown }).source === 'string'
      || typeof (error as { category?: unknown }).category === 'string'
      || typeof (error as { state?: unknown }).state === 'string'
    )
  );
}

function isErrorPropertyLike(error: unknown): error is ErrorPropertyLike {
  return Boolean(
    error
    && typeof error === 'object'
    && typeof (error as { error?: unknown }).error === 'string'
  );
}

function readNumberProperty(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readStringProperty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readBooleanProperty(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Normalize any thrown value into an owned, frozen `StructuredDaemonErrorBody`.
 * Only documented scalar fields are retained; caller identity and serialization hooks are not.
 *
 * Handles `GoodVibesError`, structured error-like objects, plain error-property
 * objects, and raw strings or `Error` instances. Internal pipeline fields
 * (`provider`, `operation`, `phase`, `providerCode`, `providerType`) are stripped
 * from the response unless `options.isPrivileged` is `true`.
 *
 * @param error - The caught value (any type).
 * @param options - Status code, fallback message, source override, and privilege flag.
 * @returns A normalized `StructuredDaemonErrorBody` ready for JSON serialization.
 */
export function buildErrorResponseBody(
  error: unknown,
  options: JsonErrorResponseOptions = {},
): StructuredDaemonErrorBody {
  const isPrivileged = options.isPrivileged === true;
  return Object.freeze(captureErrorBodyFields(buildUnreferencedErrorResponseBody(error, options, isPrivileged)));
}

/** Only documented scalar fields enter the owned wire body. No supplied serialization hook is copied or called. */
function captureErrorBodyFields(input: StructuredDaemonErrorBody): StructuredDaemonErrorBody {
  const fields = Object.getOwnPropertyDescriptors(input);
  const value = (key: string): unknown => {
    const field = fields[key]; return field && Object.hasOwn(field, 'value') ? field.value : undefined;
  };
  const error = value('error');
  const out = Object.assign(Object.create(null) as Record<string, unknown>, { error: typeof error === 'string' ? error : 'Unexpected error' });
  for (const key of ['hint', 'code', 'provider', 'operation', 'phase', 'requestId', 'providerCode', 'providerType']) {
    const field = value(key); if (typeof field === 'string') out[key] = field;
  }
  const category = value('category'); const source = value('source');
  if (typeof category === 'string' && normalizeCategory(category) !== undefined) out.category = category;
  if (typeof source === 'string' && normalizeSource(source) !== undefined) out.source = source;
  const state = value('state'); if (typeof state === 'string' && state.trim().length > 0) out.state = state;
  const next = readNextSteps(value('next')); if (next !== undefined) out.next = Object.freeze([...next]);
  const recoverable = value('recoverable'); if (typeof recoverable === 'boolean') out.recoverable = recoverable;
  const status = value('status'); if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) out.status = status;
  const retry = value('retryAfterMs'); if (typeof retry === 'number' && Number.isFinite(retry) && retry >= 0) out.retryAfterMs = retry;
  for (const key of SCOPE_LIST_FIELDS) {
    const list = value(key);
    if (Array.isArray(list) && list.every((entry) => typeof entry === 'string')) out[key] = Object.freeze([...list]);
  }
  return out as unknown as StructuredDaemonErrorBody;
}

/** The scope lists a missing-scope refusal names; carried on every copy of the body, privileged or not. */
const SCOPE_LIST_FIELDS = ['requiredScopes', 'grantedScopes', 'missingScopes'] as const;

/** A missing-scope refusal: the one body every route answers with when the caller lacks a scope. */
export interface MissingScopeErrorBody extends StructuredDaemonErrorBody {
  readonly code: 'MISSING_SCOPE';
  readonly category: 'authorization';
  readonly status: 403;
  readonly requiredScopes: readonly string[];
  readonly grantedScopes: readonly string[];
  readonly missingScopes: readonly string[];
}

/**
 * The missing-scope refusal for `target`, or null when `granted` covers every
 * scope in `required` (`anyOf: true` when one of them is enough). Answer it
 * with {@link jsonErrorResponse}; the scope lists survive serialization.
 */
export function missingScopeRefusal(
  target: string,
  required: readonly string[],
  granted: readonly string[] | undefined,
  options: { readonly anyOf?: boolean; readonly hint?: string } = {},
): MissingScopeErrorBody | null {
  const held = granted ?? [];
  const missing = missingScopes(held, required);
  if (missing.length === 0 || (options.anyOf === true && missing.length < required.length)) return null;
  const named = options.anyOf === true ? required.join(' or ') : missing.join(', ');
  return {
    error: `Missing required scope${options.anyOf === true || missing.length === 1 ? '' : 's'} for ${target}: ${named}`,
    code: 'MISSING_SCOPE',
    category: 'authorization',
    source: 'permission',
    recoverable: false,
    status: 403,
    state: `the credential does not hold ${named}`,
    next: [options.hint ?? `Use a credential that holds ${named}, or an admin session.`],
    requiredScopes: [...required],
    grantedScopes: [...held],
    missingScopes: missing,
  };
}

function buildUnreferencedErrorResponseBody(error: unknown, options: JsonErrorResponseOptions, isPrivileged: boolean): StructuredDaemonErrorBody {
  // Only expose internal pipeline fields to the privilege value captured by the caller.
  if (isStructuredDaemonErrorBody(error)) {
    const captured = captureErrorBodyFields(error);
    if (isPrivileged) return captured;
    // strip pipeline-internal fields before returning to unprivileged callers.
    const safe: StructuredDaemonErrorBody = {
      error: captured.error,
      ...(captured.state !== undefined ? { state: captured.state } : {}),
      ...(captured.next !== undefined ? { next: captured.next } : {}),
      ...(captured.hint !== undefined ? { hint: captured.hint } : {}),
      ...(captured.code !== undefined ? { code: captured.code } : {}),
      ...(captured.category !== undefined ? { category: captured.category } : {}),
      ...(captured.source !== undefined ? { source: captured.source } : {}),
      ...(captured.recoverable !== undefined ? { recoverable: captured.recoverable } : {}),
      ...(captured.status !== undefined ? { status: captured.status } : {}),
      // Both are caller-facing: a retry wait the client must honor and the id support asks for.
      ...(captured.retryAfterMs !== undefined ? { retryAfterMs: captured.retryAfterMs } : {}),
      ...(captured.requestId !== undefined ? { requestId: captured.requestId } : {}),
    };
    const lists = captured as unknown as Readonly<Record<string, unknown>>;
    for (const key of SCOPE_LIST_FIELDS) {
      if (lists[key] !== undefined) Object.assign(safe, { [key]: lists[key] });
    }
    return safe;
  }
  if (error instanceof GoodVibesError || isStructuredErrorLike(error)) {
    // An error without a status of its own is answered with the caller's status,
    // so its category and wording are judged against that status too.
    const status = (error instanceof GoodVibesError
      ? error.status
      : error.status ?? error.statusCode) ?? options.status;
    const provider = error.provider;
    const message = error.message;
    const providerCode = error.providerCode;
    const phase = error.phase;
    const requestId = error.requestId;
    const fixed = fixedCategory(normalizeCategory(error.category), status, error.code ?? providerCode, message, error);
    const refused = refusalFields(error);
    const providerAttributed = isProviderAttributed({
      source: normalizeSource(error.source) ?? options.source,
      provider,
      providerCode,
      providerType: error.providerType,
    });
    const category = settleCategory(fixed, status, providerAttributed, options.failure);
    // A reading that turned a provisional category into billing replaces the
    // hint the error carried for that provisional category.
    const ownHint = category === fixed ? (error instanceof GoodVibesError ? error.hint : error.hint ?? error.guidance) ?? refused.next?.[0] : undefined;
    const hint = ownHint ?? inferHint(category, status, providerAttributed, providerCode, options.failure?.contextExceeded === true);
    const summary = buildSummary(message, {
      requestId,
      providerCode,
      phase,
    });
    // The answer may carry the route's status rather than the error's own, so a
    // recoverable the error did not state is read from what the body says (its
    // status, retry wait, code and category), the same reading a client makes.
    const recoverable = statedRetryable(error)
      ?? (error instanceof GoodVibesError
        ? structuredTransience({ status, retryAfterMs: error.retryAfterMs, code: error.code, category })?.failureClass === 'retryable'
        : undefined);
    return {
      error: summary,
      ...refused,
      ...(hint ? { hint } : {}),
      ...(error.code ? { code: error.code } : {}),
      category,
      ...(normalizeSource(error.source) ? { source: normalizeSource(error.source) } : {}),
      ...(recoverable !== undefined ? { recoverable } : {}),
      ...(status !== undefined ? { status } : {}),
      // strip pipeline-internal fields for unprivileged callers.
      ...(isPrivileged && provider ? { provider } : {}),
      ...(isPrivileged && error.operation ? { operation: error.operation } : {}),
      ...(isPrivileged && phase ? { phase } : {}),
      ...(requestId ? { requestId } : {}),
      ...(isPrivileged && providerCode ? { providerCode } : {}),
      ...(isPrivileged && error.providerType ? { providerType: error.providerType } : {}),
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    };
  }
  if (isErrorPropertyLike(error)) {
    const rawStatus = readNumberProperty(error.status) ?? readNumberProperty(error.statusCode);
    const status = rawStatus !== undefined
      ? (rawStatus >= 100 && rawStatus <= 599 ? rawStatus : options.status)
      : options.status;
    const code = readStringProperty(error.code);
    const provider = readStringProperty(error.provider);
    const providerCode = readStringProperty(error.providerCode);
    const phase = readStringProperty(error.phase);
    const requestId = readStringProperty(error.requestId);
    const source = normalizeSource(readStringProperty(error.source));
    const recoverable = readBooleanProperty(error.recoverable);
    const operation = readStringProperty(error.operation);
    const providerType = readStringProperty(error.providerType);
    const retryAfterMs = readNumberProperty(error.retryAfterMs);
    const message = error.error.trim() || options.fallbackMessage || 'Unexpected error';
    const fixed = fixedCategory(normalizeCategory(readStringProperty(error.category)), status, code ?? providerCode, message, error);
    const refused = refusalFields(error);
    const providerAttributed = isProviderAttributed({ source: source ?? options.source, provider, providerCode, providerType });
    const category = settleCategory(fixed, status, providerAttributed, options.failure);
    const ownHint = category === fixed ? readStringProperty(error.hint) ?? readStringProperty(error.guidance) ?? refused.next?.[0] : undefined;
    const hint = ownHint ?? inferHint(category, status, providerAttributed, providerCode, options.failure?.contextExceeded === true);
    return {
      error: buildSummary(message, { requestId, providerCode, phase }),
      ...refused,
      ...(hint ? { hint } : {}),
      ...(code ? { code } : {}),
      category,
      ...(source ? { source } : {}),
      ...(recoverable !== undefined ? { recoverable } : {}),
      ...(status !== undefined ? { status } : {}),
      // strip pipeline-internal fields for unprivileged callers.
      ...(isPrivileged && provider ? { provider } : {}),
      ...(isPrivileged && operation ? { operation } : {}),
      ...(isPrivileged && phase ? { phase } : {}),
      ...(requestId ? { requestId } : {}),
      ...(isPrivileged && providerCode ? { providerCode } : {}),
      ...(isPrivileged && providerType ? { providerType } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  const message = readMessage(error, options.fallbackMessage);
  const category = settleCategory(fixedCategory(undefined, options.status, undefined, message, error), options.status, options.source === 'provider', options.failure);
  const hint = inferHint(category, options.status, options.source === 'provider');
  return {
    error: message,
    ...(hint ? { hint } : {}),
    category,
    ...(options.source ? { source: options.source } : {}),
    ...(options.status !== undefined ? { status: options.status } : {}),
  };
}

/**
 * What a reading of the error would be about, and whether structure leaves
 * the category open.
 */
interface Wording {
  readonly message: string;
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly errorName: string | undefined;
  readonly open: boolean;
}

/**
 * Whether the wording can change the body: only for a provider's failure,
 * when it carries no category, status, errno code or timeout class at all
 * ({@link classifyFailure} is the first step), or when it is a provider's 400
 * or 429 that may be a spent account. The daemon's own errors (a conflict, a
 * body too large, an unsupported type, an unprocessable request) take their
 * category from their status and are answered at once.
 */
function wordingDecides(fixed: DaemonErrorCategory | undefined, status: number | undefined, fromProvider: boolean): boolean {
  if (!fromProvider) return false;
  if (fixed !== undefined && fixed !== 'unknown') return categoryDependsOnWording(fixed, status, fromProvider);
  return status === undefined;
}

function wordingOf(error: unknown, options: JsonErrorResponseOptions): Wording | undefined {
  if (isStructuredDaemonErrorBody(error)) return undefined;
  // A refusal states what it is; its wording is never read.
  if (error !== null && typeof error === 'object' && refusalFields(error).state !== undefined) return undefined;
  if (error instanceof GoodVibesError || isStructuredErrorLike(error)) {
    const status = (error instanceof GoodVibesError ? error.status : error.status ?? error.statusCode) ?? options.status;
    const code = error.code ?? error.providerCode;
    const fixed = fixedCategory(normalizeCategory(error.category), status, code, error.message, error);
    const fromProvider = isProviderAttributed({
      source: normalizeSource(error.source) ?? options.source,
      provider: error.provider,
      providerCode: error.providerCode,
      providerType: error.providerType,
    });
    return { message: error.message, status, code, errorName: error instanceof Error ? error.name : undefined, open: wordingDecides(fixed, status, fromProvider) };
  }
  if (isErrorPropertyLike(error)) {
    const rawStatus = readNumberProperty(error.status) ?? readNumberProperty(error.statusCode);
    const status = rawStatus !== undefined && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : options.status;
    const code = readStringProperty(error.code) ?? readStringProperty(error.providerCode);
    const message = error.error.trim() || options.fallbackMessage || 'Unexpected error';
    const fixed = fixedCategory(normalizeCategory(readStringProperty(error.category)), status, code, message, error);
    const fromProvider = isProviderAttributed({
      source: normalizeSource(readStringProperty(error.source)) ?? options.source,
      provider: readStringProperty(error.provider),
      providerCode: readStringProperty(error.providerCode),
      providerType: readStringProperty(error.providerType),
    });
    return { message, status, code, errorName: undefined, open: wordingDecides(fixed, status, fromProvider) };
  }
  const message = readMessage(error, options.fallbackMessage);
  const fixed = fixedCategory(undefined, options.status, undefined, message, error);
  return {
    message,
    status: options.status,
    code: undefined,
    errorName: error instanceof Error ? error.name : undefined,
    open: wordingDecides(fixed, options.status, options.source === 'provider'),
  };
}

/**
 * {@link buildErrorResponseBody} with the error's wording read by Jev only
 * when the error carries no category, status, errno code or timeout class, or
 * is a provider's 400 or 429 that may be a spent account. Otherwise, and for
 * every refusal, no request is made.
 */
export async function readErrorResponseBody(
  error: unknown,
  options: JsonErrorResponseOptions & { readonly site?: string | undefined } = {},
): Promise<StructuredDaemonErrorBody> {
  const wording = wordingOf(error, options);
  if (wording === undefined || !wording.open) return buildErrorResponseBody(error, options);
  let failure: FailureConclusions;
  try {
    failure = await readFailure(
      { message: wording.message, status: wording.status, code: wording.code, errorName: wording.errorName },
      options.site ?? 'daemon.error-response',
    );
  } catch {
    // Answering an error is the one path that must not throw: with no usable
    // decision model the body is built from structure alone (the same body an
    // error with a known status gets), so the caller still receives its status
    // and message instead of a rejected response.
    return buildErrorResponseBody(error, options);
  }
  return buildErrorResponseBody(error, { ...options, failure });
}

/**
 * Produce a JSON `Response` from any thrown value, normalizing to a
 * `StructuredDaemonErrorBody` before writing the wire response. The category
 * comes from structure (the error's own category, status, errno code); a
 * caught error whose category depends on its wording goes through
 * {@link readJsonErrorResponse} instead.
 *
 * @param error - The caught value (any type).
 * @param options - Optional status, fallback message, source, and privilege flag.
 * @returns A `Response` with `Content-Type: application/json` and the resolved status.
 */
export function jsonErrorResponse(error: unknown, options: JsonErrorResponseOptions = {}): Response {
  return responseFor(buildErrorResponseBody(error, options), options);
}

/** What a caller without a valid operator credential is told to do. */
export const AUTHENTICATION_REQUIRED_GUIDANCE = 'Authenticate with the operator shared token or an authenticated user session before calling daemon APIs.';

/**
 * The one answer for a request without a valid credential, on every route
 * and listener: code `AUTH_REQUIRED`, category `authentication`, and what to
 * do, so a client or an agent matches one refusal. `guidance` replaces the
 * default next step where the credential is a different one (a remote peer
 * token) or must arrive another way (on a WebSocket upgrade).
 */
export function authenticationRequiredResponse(
  guidance: string = AUTHENTICATION_REQUIRED_GUIDANCE,
  options?: { readonly headers?: Readonly<Record<string, string>> | undefined },
): Response {
  return jsonErrorResponse({
    error: 'Authentication required',
    code: 'AUTH_REQUIRED',
    category: 'authentication',
    source: 'runtime',
    guidance,
  }, { status: 401, ...(options?.headers ? { headers: options.headers } : {}) });
}

/**
 * {@link jsonErrorResponse} for a caught error: when structure leaves the
 * category open, Jev reads the wording first (see {@link readErrorResponseBody}).
 */
export async function readJsonErrorResponse(
  error: unknown,
  options: JsonErrorResponseOptions & { readonly site?: string | undefined } = {},
): Promise<Response> {
  return responseFor(await readErrorResponseBody(error, options), options);
}

const CLIENT_STATUS_BY_CATEGORY: Readonly<Record<string, number>> = {
  bad_request: 400,
  authentication: 401,
  authorization: 403,
  permission: 403,
  not_found: 404,
  rate_limit: 429,
};

function ownStatusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const { status, statusCode } = error as { readonly status?: unknown; readonly statusCode?: unknown };
  for (const candidate of [status, statusCode]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate <= 599) return candidate;
  }
  return undefined;
}

/**
 * The HTTP status for a failure thrown by a service the route called (as
 * opposed to a request the route could already see was malformed): the
 * error's own 4xx/5xx status, 503 for an error that says it is retryable, the
 * client status its own category names, and otherwise `fallback` (500 unless a
 * route's service is known to refuse with statusless errors). A fixed 400 or
 * 404 at such a call site told clients that a full disk or a provider outage
 * was a mistake in their request.
 */
export function serviceFailureStatus(error: unknown, fallback = 500): number {
  const own = ownStatusOf(error);
  if (own !== undefined) return own;
  if (error !== null && typeof error === 'object') {
    if ((error as { readonly retryable?: unknown }).retryable === true) return 503;
    // A failed system call (a full disk, a lost file, a refused connection) is
    // the daemon's failure, never a mistake in the request.
    if (typeof (error as { readonly syscall?: unknown }).syscall === 'string') return classifyFailure(error)?.retryable === true ? 503 : 500;
    const category = (error as { readonly category?: unknown }).category;
    if (typeof category === 'string' && Object.hasOwn(CLIENT_STATUS_BY_CATEGORY, category)) return CLIENT_STATUS_BY_CATEGORY[category]!;
  }
  return fallback;
}

/**
 * {@link readJsonErrorResponse} for a caught service failure, with its status from
 * {@link serviceFailureStatus}. `fallbackStatus` is for a service that refuses a
 * request with errors that carry no status; everything that does carry one keeps it.
 */
export function readServiceErrorResponse(
  error: unknown,
  options: Omit<JsonErrorResponseOptions, 'status'> & { readonly site?: string | undefined; readonly fallbackStatus?: number | undefined } = {},
): Promise<Response> {
  const { fallbackStatus, ...rest } = options;
  return readJsonErrorResponse(error, { ...rest, status: serviceFailureStatus(error, fallbackStatus) });
}

function responseFor(body: StructuredDaemonErrorBody, options: JsonErrorResponseOptions): Response {
  const status = options.status ?? body.status ?? 500;
  return Response.json(
    Object.assign(Object.create(null) as Record<string, unknown>, body, { status }),
    { status, ...(options.headers ? { headers: options.headers } : {}) },
  );
}

/**
 * Extract the human-readable error string from any thrown value, using the same
 * normalization logic as `buildErrorResponseBody`.
 *
 * @param error - The caught value (any type).
 * @param options - Optional fallback message and status for category inference.
 * @returns The normalized error message string.
 */
export function summarizeErrorForRecord(error: unknown, options: JsonErrorResponseOptions = {}): string {
  return buildErrorResponseBody(error, options).error;
}
