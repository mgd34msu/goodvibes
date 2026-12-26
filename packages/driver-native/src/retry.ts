import { AsyncLocalStorage } from 'node:async_hooks';
import { randomInt } from 'node:crypto';
import { redactKnownValues } from '@goodvibes/redaction';
import { NoAnswerError } from '@goodvibes/sandbox';
import { firstChars, unrefTimer } from '@goodvibes/contracts';

/**
 * Structured provider failure classification, Retry-After + jitter retry policy,
 * consecutive-error circuit breaker, provider health tracker, and completion-repair
 * AsyncLocalStorage context lifted from `main`.
 */

export type ProviderFailureCategory =
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'service'
  | 'protocol'
  | 'authentication'
  | 'authorization'
  | 'billing'
  | 'not_found'
  | 'bad_request'
  | 'context_exceeded'
  | 'cancelled'
  | 'unknown';

export interface ClassifiedProviderFailure {
  readonly category: ProviderFailureCategory;
  readonly statusCode?: number | undefined;
  readonly retryAfterMs?: number | undefined;
  readonly retryable: boolean;
  readonly message: string;
}

export class ProviderHttpError extends Error {
  readonly statusCode: number;
  readonly retryAfterMs?: number | undefined;
  readonly errorCode?: string | undefined;
  readonly body: string;

  constructor(
    message: string,
    options: {
      readonly statusCode: number;
      readonly body?: string | undefined;
      readonly retryAfterMs?: number | undefined;
      readonly errorCode?: string | undefined;
    },
  ) {
    super(message);
    this.name = 'ProviderHttpError';
    this.statusCode = options.statusCode;
    this.body = options.body ?? '';
    this.retryAfterMs = options.retryAfterMs;
    this.errorCode = options.errorCode;
  }
}

export const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
export const MAX_HONOURED_RETRY_AFTER_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_INITIAL_RETRY_DELAY_MS = 1_000;
export const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;

export const CONTEXT_REFUSAL_CODES = new Set([
  'context_length_exceeded',
  'request_too_large',
  'string_above_max_length',
]);
export const CONTEXT_REFUSAL_STATUSES = new Set([400, 413, 422]);

export const STATED_CONTEXT_LIMIT_WORDINGS: readonly RegExp[] = [
  /maximum context length(?: of| is|:)?\s*(\d[\d,_]*)/i,
  /(?:context|input) (?:length|window|size) (?:limit )?(?:of|is|:|=)\s*(\d[\d,_]*)/i,
  />\s*(\d[\d,_]*)\s*(?:tokens\s*)?maximum/i,
  /maximum number of (?:input )?tokens (?:allowed|is|of)?\D{0,6}(\d[\d,_]*)/i,
  /(?:token|context) limit(?: of| is|:)\s*(\d[\d,_]*)/i,
  /n_ctx\D{0,6}(\d[\d,_]*)/i,
];

/**
 * What providers say of a request that is too long together with the longest answer it may have: how long it is without
 * the answer (`sent`) or with it (`all`), the answer, and what the model takes, if that does not stand elsewhere.
 */
const WITH_ANSWER_WORDINGS: readonly RegExp[] = [
  // "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000"
  /(?<sent>\d[\d,_]*)\s*\+\s*(?<answer>\d[\d,_]*)\s*>\s*(?<limit>\d[\d,_]*)/,
  // "'max_tokens' is too large: 32000. [...] your request has 120000 input tokens (32000 > 131072 - 120000)"
  /(?<answer>\d[\d,_]*)\s*>\s*(?<limit>\d[\d,_]*)\s*-\s*(?<sent>\d[\d,_]*)/,
  // "you requested about 94590 tokens (62590 of text input, 32000 in the output)"
  // "You requested a total of 94590 tokens: 62590 tokens from the input messages and 32000 tokens for the completion."
  /\brequested\D{0,20}(?<all>\d[\d,_]*) tokens\b[^)]{0,150}?(?<answer>\d[\d,_]*) (?:tokens )?(?:in|for) the (?:completion|output)/i,
];

const plainNumber = (digits: string | undefined): number => Number.parseInt((digits ?? '').replace(/[,_]/g, ''), 10);

/** What a provider says in a refusal that may be about the length of a request; empty for every other one. */
const textOfRefusal = (refusal: unknown): string =>
  refusal instanceof ProviderHttpError && CONTEXT_REFUSAL_STATUSES.has(refusal.statusCode) ? `${refusal.message} ${refusal.body}` : '';

function lengthsWithAnswer(text: string): { readonly sent: number; readonly answer: number; readonly limit: number } | undefined {
  for (const wording of WITH_ANSWER_WORDINGS) {
    const said = wording.exec(text)?.groups;
    if (!said) continue;
    const answer = plainNumber(said['answer']);
    return { answer, sent: said['sent'] ? plainNumber(said['sent']) : plainNumber(said['all']) - answer, limit: plainNumber(said['limit']) };
  }
  return undefined;
}

/**
 * When a provider refuses a request only together with its answer: the longest answer the request could have had, which
 * some providers set themselves, and what there is room for.
 */
export function statedRoomForAnswer(refusal: unknown): { readonly answer: number; readonly room: number } | undefined {
  const text = textOfRefusal(refusal);
  const lengths = lengthsWithAnswer(text);
  const room = lengths ? (extractStatedContextLimit(text) ?? 0) - lengths.sent : 0;
  return lengths && room > 0 ? { answer: lengths.answer, room } : undefined;
}

/** Whether a provider says that a request is too long and gives no numbers, so that the answer asked for can be the reason too. */
export const isTooLongWithoutNumbers = (refusal: unknown): boolean =>
  isContextSizeExceededError(refusal) && extractStatedContextLimit(textOfRefusal(refusal)) === null;

export function extractStatedContextLimit(text: string): number | null {
  const withAnswer = lengthsWithAnswer(text)?.limit ?? 0;
  if (withAnswer >= 1024 && withAnswer <= 10_000_000) return withAnswer;
  for (const re of STATED_CONTEXT_LIMIT_WORDINGS) {
    const m = re.exec(text);
    if (!m?.[1]) continue;
    const digits = m[1].replace(/[,_]/g, '');
    const parsed = Number.parseInt(digits, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1024 && parsed <= 10_000_000) {
      return parsed;
    }
  }
  return null;
}

export function isContextSizeExceededError(err: unknown): boolean {
  const status = err instanceof ProviderHttpError
    ? err.statusCode
    : (err && typeof err === 'object' && 'statusCode' in err && typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : undefined);
  const code = err instanceof ProviderHttpError
    ? err.errorCode
    : (err && typeof err === 'object' && 'errorCode' in err && typeof (err as { errorCode?: unknown }).errorCode === 'string'
        ? (err as { errorCode: string }).errorCode
        : undefined);
  if (status !== undefined && !CONTEXT_REFUSAL_STATUSES.has(status)) return false;
  if (code && CONTEXT_REFUSAL_CODES.has(code)) return true;
  const text = err instanceof ProviderHttpError
    ? `${err.message} ${err.body}`
    : err instanceof Error
      ? err.message
      : String(err);
  if (extractStatedContextLimit(text) !== null) return true;
  return /context_length_exceeded|prompt is too long|input is too long|too many tokens|maximum context length|request_too_large|string_above_max_length|exceeds? (?:the )?(?:model'?s? )?(?:max(?:imum)? )?context/i.test(text);
}

/** Parse HTTP `Retry-After` header (delta seconds OR HTTP-date) into ms. */
export function parseRetryAfterMs(rawHeader: string | null | undefined, now = Date.now()): number | undefined {
  if (!rawHeader) return undefined;
  const trimmed = rawHeader.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    const ms = Math.round(seconds * 1000);
    return Number.isFinite(ms) ? ms : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - now);
  }
  return undefined;
}

export function extractErrorCodeFromBody(body: string): string | undefined {
  try {
    const raw: unknown = JSON.parse(body);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const parsed = raw as { error?: { code?: unknown; type?: unknown }; code?: unknown };
    if (typeof parsed.error?.code === 'string') return parsed.error.code;
    if (typeof parsed.error?.type === 'string') return parsed.error.type;
    if (typeof parsed.code === 'string') return parsed.code;
  } catch {
    // Non-JSON body
  }
  return undefined;
}

/** How a connection failed when trying again may help. */
const WORTH_ANOTHER_TRY: ReadonlySet<string> = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND']);

export function classifyProviderFailure(err: unknown): ClassifiedProviderFailure {
  const message = err instanceof Error ? err.message : String(err);
  const statusCode = err instanceof ProviderHttpError
    ? err.statusCode
    : (err && typeof err === 'object' && 'statusCode' in err && typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : undefined);
  const retryAfterMs = err instanceof ProviderHttpError ? err.retryAfterMs : undefined;
  const fullBody = err instanceof ProviderHttpError ? (err.body ?? '') : '';
  const errorCode = err instanceof ProviderHttpError ? (err.errorCode ?? '') : '';
  if (
    statusCode === undefined
    && err instanceof Error
    && (err.name === 'AbortError' || /^request aborted$/i.test(message.trim()) || err.message === 'The operation was aborted.')
  ) {
    return { category: 'cancelled', retryable: false, message };
  }

  if (isContextSizeExceededError(err)) {
    return { category: 'context_exceeded', statusCode, retryable: false, message };
  }
  if (statusCode === 402) {
    return { category: 'billing', statusCode, retryable: false, message };
  }
  const billingHaystack = `${message}\n${errorCode}\n${fullBody}`;
  if (
    (statusCode === undefined || statusCode === 400 || statusCode === 429)
    && /insufficient_quota|billing[_ -]?(?:hard[_ -]?limit|limit|error|disabled|not active|issue|details)|exceeded your current quota|payment required|credit balance is too low|out of credits|insufficient (?:funds|credits)/i.test(billingHaystack)
  ) {
    return { category: 'billing', statusCode, retryable: false, message };
  }
  if (statusCode === 401) {
    return { category: 'authentication', statusCode, retryable: false, message };
  }
  if (statusCode === 403) {
    return { category: 'authorization', statusCode, retryable: false, message };
  }
  if (statusCode === 404) {
    return { category: 'not_found', statusCode, retryable: false, message };
  }
  if (statusCode === 429) {
    return { category: 'rate_limit', statusCode, retryAfterMs, retryable: true, message };
  }
  if (statusCode === 408) {
    return { category: 'timeout', statusCode, retryAfterMs, retryable: true, message };
  }
  if (statusCode !== undefined && TRANSIENT_HTTP_STATUSES.has(statusCode)) {
    return { category: 'service', statusCode, retryAfterMs, retryable: true, message };
  }
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return { category: 'bad_request', statusCode, retryable: false, message };
  }
  if (statusCode === undefined && err instanceof Error && err.name === 'TimeoutError') {
    return { category: 'timeout', retryable: true, message };
  }
  const isNetwork = err instanceof NoAnswerError
    ? WORTH_ANOTHER_TRY.has(err.code)
    : /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|network|stream closed prematurely/i.test(message);
  if (statusCode === undefined && isNetwork) {
    return { category: 'network', retryable: true, message };
  }
  return { category: 'unknown', statusCode, retryable: false, message };
}

export interface RetryPolicyOptions {
  readonly maxRetries?: number | undefined;
  readonly initialDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly maxHonouredRetryAfterMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Runs outside the retry try/catch so authority/precondition rejections never consume retries. */
  readonly beforeAttempt?: (() => Promise<void> | void) | undefined;
  /** Return false once any output delta has already been delivered to prevent duplicate streamed replies. */
  readonly canRetry?: (() => boolean) | undefined;
  readonly onRetry?: ((attempt: number, maxRetries: number, delayMs: number, error: unknown) => void) | undefined;
  /** Injectable sleeper for deterministic zero-sleep unit tests. */
  readonly sleepImpl?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  /** Injectable jitter generator `[0, maxExclusive)` for deterministic tests. */
  readonly jitterImpl?: ((maxExclusive: number) => number) | undefined;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') {
    return signal.reason;
  }
  const err = new Error('Request aborted');
  err.name = 'AbortError';
  return err;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return signal?.aborted ? Promise.reject(createAbortError(signal)) : Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryPolicyOptions = {},
): Promise<T> {
  const rawMaxRetries = options.maxRetries !== undefined && Number.isFinite(options.maxRetries)
    ? options.maxRetries
    : DEFAULT_MAX_RETRIES;
  const maxRetries = Math.max(0, Math.min(100, Math.floor(rawMaxRetries)));
  const rawInitialDelay = options.initialDelayMs !== undefined && Number.isFinite(options.initialDelayMs)
    ? options.initialDelayMs
    : DEFAULT_INITIAL_RETRY_DELAY_MS;
  const initialDelayMs = Math.max(0, rawInitialDelay);
  const rawMaxDelay = options.maxDelayMs !== undefined && Number.isFinite(options.maxDelayMs)
    ? options.maxDelayMs
    : DEFAULT_MAX_RETRY_DELAY_MS;
  const maxDelayMs = Math.max(initialDelayMs, rawMaxDelay);
  const maxRetryAfter = options.maxHonouredRetryAfterMs !== undefined && Number.isFinite(options.maxHonouredRetryAfterMs)
    ? Math.max(0, options.maxHonouredRetryAfterMs)
    : MAX_HONOURED_RETRY_AFTER_MS;
  const sleeper = options.sleepImpl ?? abortableSleep;
  const jitter = options.jitterImpl ?? ((maxExclusive: number) => (maxExclusive <= 1 ? 0 : randomInt(0, maxExclusive)));

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (options.signal?.aborted) {
      throw createAbortError(options.signal);
    }
    if (options.beforeAttempt) {
      await options.beforeAttempt();
    }
    try {
      return await operation(attempt);
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries) {
        // The kernel would otherwise start the whole reply over, and with it every one of these tries.
        if (attempt > 0 && err instanceof NoAnswerError) Object.assign(err, { retryable: false });
        throw err;
      }
      if (options.signal?.aborted) throw err;
      if (options.canRetry && !options.canRetry()) throw err;

      const classified = classifyProviderFailure(err);
      if (!classified.retryable || classified.category === 'billing' || classified.statusCode === 402) {
        throw err;
      }
      if (classified.retryAfterMs !== undefined && classified.retryAfterMs > maxRetryAfter) {
        throw err;
      }

      const jitterWindow = initialDelayMs > 0 ? Math.max(1, Math.floor(initialDelayMs) + 1) : 0;
      const jitterMs = jitterWindow > 0 ? jitter(jitterWindow) : 0;
      const backoffMs = Math.min(initialDelayMs * (2 ** attempt) + jitterMs, maxDelayMs);
      const delayMs = classified.retryAfterMs !== undefined
        ? Math.max(backoffMs, classified.retryAfterMs)
        : backoffMs;

      options.onRetry?.(attempt + 1, maxRetries, delayMs, err);
      await sleeper(delayMs, options.signal);
      if (options.signal?.aborted) {
        throw createAbortError(options.signal);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

// ---------------------------------------------------------------------------
// Consecutive Error Circuit Breaker
// ---------------------------------------------------------------------------

export const CONSECUTIVE_ERROR_WARN = 5;
export const CONSECUTIVE_ERROR_BREAK = 10;
export const CIRCUIT_BREAKER_TRIPPED = 'circuit_breaker';

export type CircuitBreakerState = 'ok' | 'warn' | 'break';

export const CONSECUTIVE_ERROR_COOLDOWN_MS = 60_000;

export class ConsecutiveErrorBreaker {
  private count = 0;
  private trippedAt: number | null = null;

  constructor(
    private readonly warnThreshold = CONSECUTIVE_ERROR_WARN,
    private readonly breakThreshold = CONSECUTIVE_ERROR_BREAK,
    private readonly cooldownMs = CONSECUTIVE_ERROR_COOLDOWN_MS,
    private readonly now: () => number = Date.now,
  ) {}

  get consecutiveErrors(): number {
    return this.count;
  }

  isTripped(): boolean {
    if (this.count < this.breakThreshold) return false;
    if (this.trippedAt !== null && this.cooldownMs > 0 && this.now() - this.trippedAt >= this.cooldownMs) {
      // Half-open recovery probe: allow one attempt after cooldown; a success clears completely,
      // another failure immediately re-trips and resets the cooldown timer.
      this.count = Math.max(0, this.breakThreshold - 1);
      this.trippedAt = null;
      return false;
    }
    return true;
  }

  remainingCooldownMs(): number {
    if (this.count < this.breakThreshold || this.trippedAt === null) return 0;
    return Math.max(0, this.cooldownMs - (this.now() - this.trippedAt));
  }

  recordAllFailed(): CircuitBreakerState {
    this.count = Math.min(this.breakThreshold, this.count + 1);
    if (this.count >= this.breakThreshold) {
      this.trippedAt = this.now();
      return 'break';
    }
    if (this.count >= this.warnThreshold) return 'warn';
    return 'ok';
  }

  recordSuccess(): void {
    this.count = 0;
    this.trippedAt = null;
  }

  reset(): void {
    this.count = 0;
    this.trippedAt = null;
  }
}

// ---------------------------------------------------------------------------
// Provider Health Tracker
// ---------------------------------------------------------------------------

export type ProviderHealthStatus =
  | 'unknown'
  | 'healthy'
  | 'degraded'
  | 'rate_limited'
  | 'auth_error'
  | 'unavailable';

export interface ProviderHealthEntry {
  readonly provider: string;
  readonly status: ProviderHealthStatus;
  readonly until: number;
  readonly reason?: string | undefined;
  readonly updatedAt: number;
}

export const TRANSIENT_HOLD_MS = 60_000;
export const RECHECK_HOLD_MS = 10 * 60_000;

export function normalizeHealthProviderKey(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  return normalized === 'gemini' ? 'google' : normalized;
}

export interface ProviderHealthTrackerOptions {
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
}

export class ProviderHealthTracker {
  private readonly entries = new Map<string, ProviderHealthEntry>();
  private readonly waiters = new Set<() => void>();
  private readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  private changeCount = 0;

  constructor(options?: ProviderHealthTrackerOptions) {
    this.secretValuesProvider = options?.secretValuesProvider;
  }

  private sanitizeReason(raw: string): string {
    return firstChars(redactKnownValues(raw, this.secretValuesProvider?.() ?? []), 400);
  }

  private notifyWaiters(): void {
    for (const wake of [...this.waiters]) {
      this.waiters.delete(wake);
      wake();
    }
  }

  recordCallOutcome(provider: string, error?: unknown, now = Date.now()): void {
    const key = normalizeHealthProviderKey(provider);
    if (error === undefined) {
      if (this.entries.delete(key)) this.notifyWaiters();
      return;
    }
    const failure = classifyProviderFailure(error);
    const safeReason = this.sanitizeReason(failure.message);
    let next: ProviderHealthEntry | undefined;
    if (failure.category === 'authentication' || failure.category === 'authorization') {
      next = { provider: key, status: 'auth_error', until: now + RECHECK_HOLD_MS, reason: safeReason, updatedAt: now };
    } else if (failure.category === 'billing') {
      next = { provider: key, status: 'unavailable', until: now + RECHECK_HOLD_MS, reason: 'billing', updatedAt: now };
    } else if (failure.category === 'rate_limit') {
      const holdMs = failure.retryAfterMs !== undefined
        ? Math.min(RECHECK_HOLD_MS, Math.max(1_000, failure.retryAfterMs))
        : TRANSIENT_HOLD_MS;
      next = { provider: key, status: 'rate_limited', until: now + holdMs, reason: safeReason, updatedAt: now };
    } else if (failure.category === 'network' || failure.category === 'timeout' || failure.category === 'service') {
      next = { provider: key, status: 'unavailable', until: now + TRANSIENT_HOLD_MS, reason: safeReason, updatedAt: now };
    }
    if (next) {
      this.entries.set(key, next);
      this.notifyWaiters();
    }
  }

  recordUnreachable(provider: string, reason: string, now = Date.now()): void {
    const key = normalizeHealthProviderKey(provider);
    const existing = this.entries.get(key);
    if (existing && existing.until > now) return;
    this.entries.set(key, {
      provider: key,
      status: 'unavailable',
      until: now + RECHECK_HOLD_MS,
      reason: this.sanitizeReason(reason),
      updatedAt: now,
    });
    this.notifyWaiters();
  }

  readHealth(now = Date.now()): Record<string, ProviderHealthEntry> {
    const out = Object.create(null) as Record<string, ProviderHealthEntry>;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.until <= now) {
        this.entries.delete(key);
      } else {
        out[key] = entry;
      }
    }
    return out;
  }

  getProviderStatus(provider: string, now = Date.now()): ProviderHealthEntry | undefined {
    const key = normalizeHealthProviderKey(provider);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.until <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Goes up whenever a key or an address was changed: what a request before that came to says nothing about the new one. */
  get changes(): number {
    return this.changeCount;
  }

  clearProvider(provider: string): void {
    this.changeCount += 1;
    const key = normalizeHealthProviderKey(provider);
    if (this.entries.delete(key)) {
      this.notifyWaiters();
    }
  }

  clearAll(): void {
    this.changeCount += 1;
    if (this.entries.size > 0) {
      this.entries.clear();
      this.notifyWaiters();
    }
  }

  nextChange(signal?: AbortSignal, now = Date.now()): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
        return;
      }
      let expiredAny = false;
      let earliestExpiry: number | undefined;
      for (const [key, entry] of this.entries.entries()) {
        if (entry.until <= now) {
          this.entries.delete(key);
          expiredAny = true;
        } else if (earliestExpiry === undefined || entry.until < earliestExpiry) {
          earliestExpiry = entry.until;
        }
      }
      if (expiredAny) {
        resolve();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.waiters.delete(onDone);
        signal?.removeEventListener('abort', onAbort);
      };
      const onDone = (): void => {
        cleanup();
        resolve();
      };
      const onAbort = (): void => {
        cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      this.waiters.add(onDone);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (earliestExpiry !== undefined) {
        timer = setTimeout(onDone, Math.max(1, earliestExpiry - now));
        unrefTimer(timer);
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Completion-Repair Context (`AsyncLocalStorage`)
// ---------------------------------------------------------------------------

const completionRepairStorage = new AsyncLocalStorage<string | undefined>();

export function withCompletionRepairContext<T>(repairContext: string | undefined, fn: () => T): T {
  return completionRepairStorage.run(repairContext, fn);
}

export function readCompletionRepairContext(): string | undefined {
  return completionRepairStorage.getStore();
}
