/**
 * origin-liveness.ts — client-origin provenance resolution and live PID-reuse-safe
 * liveness evaluation for daemon-managed jobs (`fleet.snapshot`, `fleet.list`,
 * `fleet.clean`, `work.list`, contracts, and hosted sessions).
 *
 * Kept outside `runtime/fleet/index.ts` so the fleet barrel bundle budget stays
 * lean and `routes/fleet.ts` stays well under the 800-line file cap.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { hostname } from 'node:os';
import { processEnded, processIdentity } from '../utils/process-identity.js';
import type { ProcessOrigin } from '../runtime/fleet/types.js';
import type { GatewayMethodInvocation } from './method-catalog-shared.js';

const invocationClientOriginStore = new AsyncLocalStorage<ProcessOrigin | undefined>();
const detachedSurviveSessionLookups = new WeakMap<object, (sessionId: string) => boolean>();

/** Register a catalog-scoped lookup for live hosted sessions with `effectiveDetachPolicy === 'survive'`. */
export function registerDetachedSurviveSessionLookup(
  catalog: object,
  lookup: (sessionId: string) => boolean,
): void {
  detachedSurviveSessionLookups.set(catalog, lookup);
}

/** Whether `sessionId` is a live hosted session whose effective detach policy is `'survive'`. */
export function isDetachedSurviveHostedSession(catalog: object, sessionId: string): boolean {
  return detachedSurviveSessionLookups.get(catalog)?.(sessionId) === true;
}

/** Run `fn` with an ambient invocation `ProcessOrigin` (used across durable/dispatch start paths). */
export function withInvocationClientOrigin<T>(origin: ProcessOrigin | undefined, fn: () => T): T {
  return invocationClientOriginStore.run(origin, fn);
}

/** The ambient invocation `ProcessOrigin` bound by the enclosing route handler, if any. */
export function currentInvocationClientOrigin(): ProcessOrigin | undefined {
  return invocationClientOriginStore.getStore();
}

export interface ResolveClientOriginOptions {
  readonly projectRoot?: string | undefined;
  readonly detached?: boolean | undefined;
  readonly fallbackProgram?: string | undefined;
}

const PROCESS_IDENTITY_RE = /^(\d+):(\d+)$/;

function inferProgram(clientKind: string | undefined, fallbackProgram: string | undefined): string | undefined {
  const kind = clientKind?.trim().toLowerCase();
  if (kind === 'web') return 'webui';
  if (kind && kind.length > 0) return kind;
  const fallback = fallbackProgram?.trim();
  return fallback && fallback.length > 0 ? fallback : undefined;
}

/**
 * Derive a normalized {@link ProcessOrigin} from a gateway invocation.
 *
 * When the daemon verified a local registered program's kernel process identity
 * (`call.process` = `<pid>:<startTicks>`), its numeric PID, `processIdentity`,
 * and `os.hostname()` win over any self-asserted `x-goodvibes-client-*` header
 * so a local client cannot spoof another PID or host.
 *
 * For non-loopback transports (`tls`, `tailnet`, `plain-network`), self-asserted
 * `pid`, `processIdentity`, and spoofed `host === os.hostname()` are dropped so a
 * remote caller can never probe daemon-host PIDs through `evaluateOriginAlive`.
 * For loopback calls without a kernel-verified registration, Linux `processIdentity`
 * is captured at request time so PID-reuse defense works for every local client.
 */
export function resolveClientOriginFromInvocation(
  invocation: Pick<GatewayMethodInvocation, 'context'>,
  opts?: ResolveClientOriginOptions,
): ProcessOrigin {
  const ctx = invocation.context;
  const call = ctx.call;
  const hinted = call?.clientOrigin;

  const verifiedMatch = typeof call?.process === 'string'
    ? PROCESS_IDENTITY_RE.exec(call.process.trim())
    : null;
  const verifiedPid = verifiedMatch ? Number(verifiedMatch[1]) : undefined;
  const hasVerifiedProcess = verifiedMatch !== null
    && verifiedPid !== undefined
    && Number.isSafeInteger(verifiedPid)
    && verifiedPid > 0;

  const localHost = hostname();
  const isRemoteTransport = ctx.transport !== undefined && ctx.transport !== 'loopback';
  const rawHintedHost = hinted?.host?.trim() || undefined;
  const rawHintedPid = hinted?.pid !== undefined && Number.isSafeInteger(hinted.pid) && hinted.pid > 0
    ? hinted.pid
    : undefined;

  let host: string | undefined;
  let pid: number | undefined;
  let processId: string | undefined;

  if (hasVerifiedProcess) {
    host = localHost;
    pid = verifiedPid;
    processId = `${verifiedPid}:${verifiedMatch[2]}`;
  } else if (isRemoteTransport) {
    host = rawHintedHost !== undefined && rawHintedHost !== localHost ? rawHintedHost : undefined;
    pid = undefined;
    processId = undefined;
  } else if (rawHintedPid !== undefined && (rawHintedHost === undefined || rawHintedHost === localHost)) {
    host = localHost;
    pid = rawHintedPid;
    processId = processIdentity(rawHintedPid);
  } else {
    host = rawHintedHost;
    pid = rawHintedPid;
  }

  const program = hinted?.program?.trim() || inferProgram(ctx.clientKind, opts?.fallbackProgram);
  const startedAt = hinted?.startedAt !== undefined && Number.isSafeInteger(hinted.startedAt) && hinted.startedAt > 0
    ? hinted.startedAt
    : undefined;
  const principal = ctx.principalId?.trim() || undefined;
  const device = ctx.credentialKind === 'device-token' && principal ? principal : undefined;
  const sessionId = call?.sessionId?.trim() || undefined;
  const projectRoot = opts?.projectRoot?.trim() || call?.project?.trim() || undefined;
  const detached = opts?.detached === true ? true : undefined;

  return {
    ...(host !== undefined ? { host } : {}),
    ...(program !== undefined ? { program } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(processId !== undefined ? { processIdentity: processId } : {}),
    ...(device !== undefined ? { device } : {}),
    ...(principal !== undefined ? { principal } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(projectRoot !== undefined ? { projectRoot } : {}),
    ...(detached === true ? { detached: true as const } : {}),
  };
}

function probePosixPid(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    return undefined;
  }
}

/**
 * Evaluate whether the originating local client process is still alive on
 * `daemonHost`. Returns `undefined` when `origin` is absent, ran on a remote
 * host, carries no valid positive integer PID, or cannot be read (`EACCES`).
 *
 * On Linux, prefers exact `<pid>:<startTicks>` kernel identity comparison via
 * `processEnded()` (defeating PID reuse and flagging `Z`/`X` zombies as dead),
 * ignoring malformed `processIdentity` strings and distinguishing `ENOENT`/`ESRCH`
 * from `EACCES`/`hidepid` via `process.kill(pid, 0)` fallback.
 * On non-Linux POSIX hosts, probes `process.kill(pid, 0)`.
 */
export function evaluateOriginAlive(
  origin: ProcessOrigin | undefined,
  daemonHost: string,
  cache?: Map<string, boolean | undefined>,
): boolean | undefined {
  if (!origin || !daemonHost || origin.host !== daemonHost) return undefined;
  const pid = origin.pid;
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return undefined;

  const validProcessId = origin.processIdentity !== undefined && PROCESS_IDENTITY_RE.test(origin.processIdentity)
    ? origin.processIdentity
    : undefined;
  const cacheKey = `${validProcessId ?? pid}:${origin.startedAt ?? ''}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey);

  let alive: boolean | undefined;
  if (process.platform === 'linux') {
    if (validProcessId !== undefined) {
      if (processEnded(validProcessId)) {
        alive = false;
      } else {
        const identityPid = Number(validProcessId.split(':', 1)[0]);
        alive = processIdentity(identityPid) === validProcessId ? true : undefined;
      }
    } else {
      const current = processIdentity(pid);
      if (current !== undefined) {
        alive = true;
      } else if (processEnded(`${pid}:0`)) {
        // processEnded returns true ONLY when /proc/<pid>/stat was gone (ENOENT/ESRCH) or Z/X zombie,
        // and false when unreadable (EACCES/hidepid).
        alive = false;
      } else {
        alive = probePosixPid(pid);
      }
    }
  } else {
    alive = probePosixPid(pid);
  }

  cache?.set(cacheKey, alive);
  return alive;
}

/** Return `origin` updated with freshly evaluated same-host `alive` status (omitted when indeterminate/remote). */
export function withEvaluatedOriginAlive(
  origin: ProcessOrigin | undefined,
  daemonHost: string,
  cache?: Map<string, boolean | undefined>,
): ProcessOrigin | undefined {
  if (!origin) return undefined;
  const alive = evaluateOriginAlive(origin, daemonHost, cache);
  if (alive === undefined) {
    if (origin.alive === undefined) return origin;
    const { alive: _alive, ...rest } = origin;
    return rest;
  }
  if (origin.alive === alive) return origin;
  return { ...origin, alive };
}

/** Runtime type guard for persisted {@link ProcessOrigin} records (checkpoint validation). */
export function isValidProcessOrigin(value: unknown): value is ProcessOrigin {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key of ['host', 'program', 'device', 'principal', 'sessionId', 'projectRoot'] as const) {
    if (record[key] !== undefined && typeof record[key] !== 'string') return false;
  }
  if (
    record['processIdentity'] !== undefined
    && (typeof record['processIdentity'] !== 'string' || !PROCESS_IDENTITY_RE.test(record['processIdentity']))
  ) {
    return false;
  }
  if (record['pid'] !== undefined && (typeof record['pid'] !== 'number' || !Number.isInteger(record['pid']) || record['pid'] <= 0)) {
    return false;
  }
  if (record['startedAt'] !== undefined && (typeof record['startedAt'] !== 'number' || !Number.isFinite(record['startedAt']) || record['startedAt'] < 0)) {
    return false;
  }
  if (record['detached'] !== undefined && typeof record['detached'] !== 'boolean') return false;
  if (record['alive'] !== undefined && typeof record['alive'] !== 'boolean') return false;
  return true;
}
