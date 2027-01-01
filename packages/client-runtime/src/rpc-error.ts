import { firstChars, type RefusalCode } from '@goodvibes/contracts';
import { NOT_REACHED, STOPPING_CODE } from './connection-errors.ts';
import { relayBase64UrlEncode } from './relay-client.ts';

export interface GoodVibesRpcErrorFields {
  readonly code?: string | undefined;
  readonly status?: number | undefined;
  readonly retryable?: boolean | undefined;
  readonly refusalCode?: string | undefined;
  readonly nextAction?: string | undefined;
  readonly next?: unknown;
  readonly challengeId?: string | undefined;
  readonly rpId?: string | undefined;
  readonly allowCredentialIds?: readonly string[] | undefined;
  readonly details?: unknown;
}

export class GoodVibesRpcError extends Error {
  readonly code?: string | undefined;
  readonly status?: number | undefined;
  readonly retryable?: boolean | undefined;
  readonly refusalCode?: string | undefined;
  readonly nextAction?: string | undefined;
  readonly next?: unknown;
  readonly challengeId?: string | undefined;
  readonly rpId?: string | undefined;
  readonly allowCredentialIds?: readonly string[] | undefined;
  readonly details?: unknown;

  constructor(message: string, fields: GoodVibesRpcErrorFields = {}) {
    super(message);
    this.name = 'GoodVibesRpcError';
    if (fields.code !== undefined) this.code = fields.code;
    if (fields.status !== undefined) this.status = fields.status;
    if (fields.retryable !== undefined) this.retryable = fields.retryable;
    if (fields.refusalCode !== undefined) this.refusalCode = fields.refusalCode;
    if (fields.nextAction !== undefined) this.nextAction = fields.nextAction;
    if (fields.next !== undefined) this.next = fields.next;
    if (fields.challengeId !== undefined) this.challengeId = fields.challengeId;
    if (fields.rpId !== undefined) this.rpId = fields.rpId;
    if (fields.allowCredentialIds !== undefined) this.allowCredentialIds = fields.allowCredentialIds;
    if (fields.details !== undefined) this.details = fields.details;
  }
}

const codeOf = (err: unknown): unknown => (err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined);

export const isRefused = (err: unknown, code: RefusalCode): boolean => codeOf(err) === code;

/** What `isRefused` goes by, to be kept when the error is gone. A newer service may give one that isn't in the list. */
export const refusalOf = (err: unknown): RefusalCode | undefined => codeOf(err) as RefusalCode | undefined;

/** The service has no such call: the module that brings it is off, or that GoodVibes is older than what is asked of it. */
export function isUnknownMethod(err: unknown): boolean {
  const code = codeOf(err);
  return code === undefined
    ? /unknown (?:rpc|method)|method not found/i.test(err instanceof Error ? err.message : String(err))
    : code === 'METHOD_NOT_FOUND';
}

/** A key for one piece of work, so that sending it again after a broken connection does not do it twice. */
export function newIdempotencyKey(): string {
  // `crypto.randomUUID` is missing on pages opened over plain http.
  return relayBase64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
}

export interface GoodVibesRpcCallOptions {
  /**
   * Marks the call as safe to repeat: the daemon does the work once per key (`newIdempotencyKey`). When the connection
   * breaks before the answer is in, the call goes out again by itself as soon as there is a connection.
   */
  readonly idempotencyKey?: string | undefined;
  /** The same for a call that needs no key, because making it twice changes nothing. */
  readonly isRepeatable?: boolean | undefined;
  /** Ends the call after this time. Without it a call lasts as long as the service works on it. */
  readonly timeoutMs?: number | undefined;
  readonly stepUpAssertion?: unknown;
  readonly signal?: AbortSignal | undefined;
  /** The caller shows how it goes on and what stops it, so that it isn't among `state.waitingCalls`. */
  readonly isShown?: boolean | undefined;
  /** The service says that it works on the call. It is asked when the answer isn't there after a second. */
  readonly onRunning?: (() => void) | undefined;
  /** Whether a workflow step waits for an answer of the user on the computer that does it, each time that changes. */
  readonly onAsking?: ((isAsking: boolean) => void) | undefined;
  /**
   * What the person has to do so that the answer comes, such as to unlock 1Password, and nothing once that is done. For a
   * caller that says so where the answer will stand. For any other it stands among `state.waitingCalls` as soon as it is known.
   */
  readonly onAwaited?: ((awaits: string | undefined) => void) | undefined;
  /**
   * Gets what ends the call from its first moment on. The service stops the work, and the call says how it ended then; where
   * that can't be stopped, only the waiting ends. It gives false when the call was over already.
   */
  readonly onBegun?: ((end: () => Promise<boolean>) => void) | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

export function parseStructuredRpcError(
  payload: unknown,
  fallbackStatus?: number,
  rawText?: string,
): GoodVibesRpcError {
  const top = asRecord(payload);
  const nestedErrorObj = asRecord(top?.['error']);
  const nestedErrorString = readNonEmptyString(top?.['error']);

  const pick = (key: string): unknown => {
    if (nestedErrorObj && nestedErrorObj[key] !== undefined) return nestedErrorObj[key];
    if (top && top[key] !== undefined) return top[key];
    return undefined;
  };

  const code = readNonEmptyString(pick('code'));
  const rawStatus = pick('status');
  const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus)
    ? rawStatus
    : fallbackStatus;
  const rawRetryable = pick('retryable');
  const retryable = typeof rawRetryable === 'boolean' ? rawRetryable : undefined;
  const refusalCode = readNonEmptyString(pick('refusalCode'));
  const nextAction = readNonEmptyString(pick('nextAction'));
  const next = pick('next');
  const challengeId = readNonEmptyString(pick('challengeId'));
  const rpId = readNonEmptyString(pick('rpId'));
  const allowCredentialIds = readStringArray(pick('allowCredentialIds'));
  const details = pick('details');

  const message =
    (code === STOPPING_CODE ? NOT_REACHED : undefined)
    ?? readNonEmptyString(nestedErrorObj?.['message'])
    ?? nestedErrorString
    ?? readNonEmptyString(top?.['message'])
    ?? code
    ?? (rawText && rawText.trim().length > 0 ? firstChars(rawText.trim(), 200) : undefined)
    ?? (status !== undefined ? `RPC failed (${status})` : 'RPC error');

  return new GoodVibesRpcError(message, {
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(refusalCode !== undefined ? { refusalCode } : {}),
    ...(nextAction !== undefined ? { nextAction } : {}),
    ...(next !== undefined ? { next } : {}),
    ...(challengeId !== undefined ? { challengeId } : {}),
    ...(rpId !== undefined ? { rpId } : {}),
    ...(allowCredentialIds !== undefined ? { allowCredentialIds } : {}),
    ...(details !== undefined ? { details } : {}),
  });
}

export function serializeStepUpAssertion(assertion: unknown): string | undefined {
  if (assertion === undefined || assertion === null) return undefined;
  if (typeof assertion === 'string') {
    const trimmed = assertion.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return relayBase64UrlEncode(new TextEncoder().encode(JSON.stringify(assertion)));
}
