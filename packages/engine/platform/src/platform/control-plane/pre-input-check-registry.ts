/**
 * In-process registry coordinating `Pre:input:submit` checks performed inside
 * `submitSurfaceMessage` with `HostedSessionSpineIntake` so a surface message
 * is neither double-checked nor allowed to bypass hooks via wire metadata.
 *
 * Tokens are single-use, bound to the exact post-hook message body, stripped
 * before any session, message, or input record is persisted or broadcast, and
 * revoked in `finally` if broker submission fails or rejects.
 */
import { randomUUID } from 'node:crypto';

export const PRE_INPUT_CHECK_TOKEN_METADATA_KEY = '__goodvibesPreInputCheckToken';

const MAX_CHECKED_SURFACE_ENTRIES = 2_048;
const checkedSurfaceInputs = new Set<string>();
const checkedSurfaceTokens = new Map<string, string>();

function surfaceInputKey(sessionId: string, inputId: string): string {
  return `${sessionId}\u0000${inputId}`;
}

function recordBoundedSet(set: Set<string>, value: string): void {
  set.delete(value);
  set.add(value);
  if (set.size > MAX_CHECKED_SURFACE_ENTRIES) {
    const oldest = set.values().next();
    if (!oldest.done) set.delete(oldest.value);
  }
}

function recordBoundedMap(map: Map<string, string>, key: string, value: string): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CHECKED_SURFACE_ENTRIES) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
}

/** Mint a single-use token bound to `body`, valid only inside this process. */
export function registerSurfacePreInputToken(body: string): string {
  const token = randomUUID();
  recordBoundedMap(checkedSurfaceTokens, token, body);
  return token;
}

/** Revoke an unconsumed token (e.g. after a rejected or throwing broker call). */
export function revokeSurfacePreInputToken(token: string | undefined): void {
  if (token !== undefined) checkedSurfaceTokens.delete(token);
}

/**
 * Validate and atomically consume a server-minted pre-input check token.
 * Always deletes the token on lookup so it can never be replayed.
 */
export function consumeSurfacePreInputToken(
  metadata: Readonly<Record<string, unknown>> | undefined,
  body: string,
): boolean {
  const token = metadata?.[PRE_INPUT_CHECK_TOKEN_METADATA_KEY];
  if (typeof token !== 'string' || token.length === 0) return false;
  const expectedBody = checkedSurfaceTokens.get(token);
  if (expectedBody === undefined) return false;
  checkedSurfaceTokens.delete(token);
  return expectedBody === body;
}

/** Return `metadata` without the internal pre-input check token key. */
export function stripPreInputCheckToken<T extends Readonly<Record<string, unknown>> | undefined>(
  metadata: T,
): T {
  if (!metadata || !Object.hasOwn(metadata, PRE_INPUT_CHECK_TOKEN_METADATA_KEY)) return metadata;
  const copy = { ...metadata } as Record<string, unknown>;
  delete copy[PRE_INPUT_CHECK_TOKEN_METADATA_KEY];
  return copy as unknown as T;
}

/** Record that `(sessionId, inputId)` has already passed `Pre:input:submit`. */
export function markSurfaceInputPreInputChecked(sessionId: string, inputId: string): void {
  recordBoundedSet(checkedSurfaceInputs, surfaceInputKey(sessionId, inputId));
}

/** Whether `(sessionId, inputId)` already passed `Pre:input:submit` inside `submitSurfaceMessage`. */
export function isSurfaceInputPreInputChecked(sessionId: string, inputId: string): boolean {
  return checkedSurfaceInputs.has(surfaceInputKey(sessionId, inputId));
}
