import { createServer } from 'node:net';
import {
  isNonOwnerTurn,
  redactLocalText,
  type DriverSessionOptions,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';

export type OpenCodeControlFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const OPENCODE_CONTROL_TIMEOUT_MS = 5_000;
const MAX_CONTROL_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SEEN_PART_TEXT_ENTRIES = 128;
const MAX_SEEN_PART_PREFIX_BYTES = 64 * 1024;

export interface OpenCodeSseStreamState {
  sawExplicitDelta: boolean;
  readonly seenPartText: Map<string, string>;
  readonly seenPartLen?: Map<string, number> | undefined;
}

/**
 * Compute any incremental delta from a cumulative `message.part.updated` text frame
 * while capping stored prefix strings in `seenPartText` at `MAX_SEEN_PART_PREFIX_BYTES`
 * and tracking true lengths in `seenPartLen`.
 */
export function updateOpenCodePartTextState(
  state: OpenCodeSseStreamState,
  seenPartLen: Map<string, number>,
  partId: string,
  nextText: string,
  hasExplicitDelta: boolean,
): string {
  const prevPrefix = state.seenPartText.get(partId) ?? '';
  const prevLen = seenPartLen.get(partId) ?? prevPrefix.length;
  let delta = '';
  if (!hasExplicitDelta && !state.sawExplicitDelta && nextText.startsWith(prevPrefix) && nextText.length > prevLen) {
    delta = nextText.slice(prevLen);
  }
  if (state.seenPartText.size >= MAX_SEEN_PART_TEXT_ENTRIES && !state.seenPartText.has(partId)) {
    const oldest = state.seenPartText.keys().next().value;
    if (oldest !== undefined) {
      state.seenPartText.delete(oldest);
      seenPartLen.delete(oldest);
    }
  }
  state.seenPartText.set(
    partId,
    nextText.length <= MAX_SEEN_PART_PREFIX_BYTES ? nextText : nextText.slice(0, MAX_SEEN_PART_PREFIX_BYTES),
  );
  seenPartLen.set(partId, nextText.length);
  return delta;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function buildOpenCodePermissionRules(
  sessionOpts: DriverSessionOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
): {
  readonly isReadOnly: boolean;
  readonly isPlan: boolean;
  readonly isNonOwner: boolean;
  readonly permission: Record<string, 'ask' | 'deny'>;
  readonly controlledConfig: { readonly permission: string; readonly configContent: string };
} {
  const isNonOwner = isNonOwnerTurn(sessionOpts.turnInputParty, env);
  const isPlan = sessionOpts.permissionMode === 'plan';
  const isReadOnly = isPlan || isNonOwner;
  const permission: Record<string, 'ask' | 'deny'> = isReadOnly
    ? {
        '*': 'ask',
        // Non-owner sessions are strictly read-only and NEVER permit shell exec
        bash: isNonOwner ? 'deny' : 'ask',
        edit: 'deny',
        write: 'deny',
        patch: 'deny',
        multiedit: 'deny',
        webfetch: 'deny',
        external_directory: 'deny',
      }
    : {
        '*': 'ask',
        bash: 'ask',
        edit: 'ask',
        write: 'ask',
        patch: 'ask',
        multiedit: 'ask',
        webfetch: 'ask',
        external_directory: 'ask',
      };
  return {
    isReadOnly,
    isPlan,
    isNonOwner,
    permission,
    controlledConfig: {
      permission: JSON.stringify(permission),
      configContent: JSON.stringify({ permission }),
    },
  };
}

/** Allocate a free ephemeral TCP port on `127.0.0.1` via `net.createServer().listen(0, '127.0.0.1')`. */
export async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', (err) => rejectPort(err));
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        rejectPort(new Error('Failed to allocate ephemeral loopback port'));
        return;
      }
      const port = addr.port;
      srv.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else resolvePort(port);
      });
    });
  });
}

/** Verify a genuine OpenCode `/global/health` HTTP 200 JSON response (never accepting 404 or unrelated HTML/text services). */
export async function isValidOpenCodeHealthResponse(resp: Response): Promise<boolean> {
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return false;
  }
  try {
    const raw = await readBoundedJsonStrict(resp, 64 * 1024, 'OpenCode health');
    const rec = asRecord(raw);
    if (!rec) return false;
    if ('healthy' in rec && rec['healthy'] !== true) return false;
    return rec['healthy'] === true || typeof rec['version'] === 'string' || rec['ok'] === true;
  } catch {
    return false;
  }
}

export function encodeSafePathSegment(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid OpenCode ${label}: unsafe path segment`);
  }
  return encodeURIComponent(trimmed);
}

/** Strictly enforce loopback origin (`http://127.0.0.1` / `http://localhost` / `http://[::1]`) for OpenCode HTTP servers. */
export function assertLoopbackBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`OpenCode baseUrl must use http:// or https:// (got ${parsed.protocol})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    throw new Error(`OpenCode HTTP server must bind to loopback only (refused host "${parsed.hostname}")`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('OpenCode baseUrl must not embed credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('OpenCode baseUrl must not include query string or fragment');
  }
  return parsed.toString().replace(/\/$/, '');
}

function clampPct(raw: number): number {
  return Math.max(0, Math.min(100, Math.round(raw)));
}

function parseFiniteNonNeg(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Extract rate-limit windows from OpenCode HTTP response headers (if any). */
export function extractOpenCodeRateLimitHeaders(
  headers: Headers,
  status?: number,
): DriverUsageLimits | undefined {
  const windows: DriverUsageWindow[] = [];
  const reqLimit = parseFiniteNonNeg(headers.get('x-ratelimit-limit-requests') ?? headers.get('x-ratelimit-limit'));
  const reqRem = parseFiniteNonNeg(headers.get('x-ratelimit-remaining-requests') ?? headers.get('x-ratelimit-remaining'));
  const reqReset = headers.get('x-ratelimit-reset-requests') ?? headers.get('x-ratelimit-reset') ?? undefined;
  if (reqLimit !== undefined && reqLimit > 0 && reqRem !== undefined) {
    windows.push({
      label: 'Requests',
      usedPct: clampPct(((reqLimit - reqRem) / reqLimit) * 100),
      ...(reqReset ? { resetsAt: reqReset.trim() } : {}),
    });
  }
  const tokLimit = parseFiniteNonNeg(headers.get('x-ratelimit-limit-tokens'));
  const tokRem = parseFiniteNonNeg(headers.get('x-ratelimit-remaining-tokens'));
  const tokReset = headers.get('x-ratelimit-reset-tokens') ?? undefined;
  if (tokLimit !== undefined && tokLimit > 0 && tokRem !== undefined) {
    windows.push({
      label: 'Tokens',
      usedPct: clampPct(((tokLimit - tokRem) / tokLimit) * 100),
      ...(tokReset ? { resetsAt: tokReset.trim() } : {}),
    });
  }
  if (windows.length === 0 && status === 429) {
    const retryAfter = headers.get('retry-after')?.trim();
    windows.push({
      label: 'Rate limit',
      usedPct: 100,
      ...(retryAfter ? { resetsAt: retryAfter } : {}),
    });
  }
  if (windows.length === 0) return undefined;
  return {
    driverId: 'opencode',
    available: true,
    partial: true,
    summary: windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · '),
    windows,
  };
}

/** Parse structured OpenCode usage JSON into `DriverUsageLimits`. */
export function parseOpenCodeUsageJson(raw: unknown): DriverUsageLimits | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const data = asRecord(rec['data']) ?? rec;
  const rawWindows = Array.isArray(data['windows'])
    ? data['windows']
    : Array.isArray(data['limits'])
      ? data['limits']
      : [];
  const windows: DriverUsageWindow[] = [];
  for (const item of rawWindows) {
    const w = asRecord(item);
    if (!w) continue;
    const label = typeof w['label'] === 'string' && w['label'].trim()
      ? w['label'].trim()
      : typeof w['name'] === 'string' && w['name'].trim()
        ? w['name'].trim()
        : undefined;
    const usedRaw = typeof w['usedPct'] === 'number'
      ? w['usedPct']
      : typeof w['usedPercent'] === 'number'
        ? w['usedPercent']
        : typeof w['utilization'] === 'number'
          ? (w['utilization'] <= 1 ? w['utilization'] * 100 : w['utilization'])
          : (typeof w['used'] === 'number' && typeof w['limit'] === 'number' && w['limit'] > 0)
            ? (w['used'] / w['limit']) * 100
            : undefined;
    if (!label || usedRaw === undefined || !Number.isFinite(usedRaw)) continue;
    const durationMinutes = typeof w['durationMinutes'] === 'number' && Number.isFinite(w['durationMinutes']) && w['durationMinutes'] > 0
      ? Math.round(w['durationMinutes'])
      : undefined;
    const resetsAt = typeof w['resetsAt'] === 'string' && w['resetsAt'].trim()
      ? w['resetsAt'].trim()
      : undefined;
    windows.push({
      label,
      usedPct: clampPct(usedRaw),
      ...(durationMinutes !== undefined ? { durationMinutes } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  const available = data['available'] === true || windows.length > 0;
  if (!available) return undefined;
  const tier = typeof data['tier'] === 'string' && data['tier'].trim() ? data['tier'].trim() : undefined;
  const summary = typeof data['summary'] === 'string' && data['summary'].trim()
    ? redactLocalText(data['summary'].trim()).slice(0, 240)
    : windows.length > 0
      ? windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ')
      : undefined;
  return {
    driverId: 'opencode',
    available: true,
    ...(data['partial'] === true ? { partial: true } : {}),
    ...(tier ? { tier } : {}),
    ...(summary ? { summary } : {}),
    windows,
  };
}

/** Capability-negotiated OpenCode HTTP usage probe. */
export async function probeOpenCodeUsageHttp(input: {
  readonly baseClean: string;
  readonly fetchImpl: OpenCodeControlFetchLike;
  readonly headers: Readonly<Record<string, string>>;
  readonly sessionId?: string | undefined;
}): Promise<DriverUsageLimits | undefined> {
  const endpoints: string[] = [];
  if (input.sessionId) {
    const encoded = encodeSafePathSegment(input.sessionId, 'sessionId');
    endpoints.push(`/session/${encoded}/usage`);
  }
  endpoints.push('/usage', '/global/usage');

  for (const endpoint of endpoints) {
    try {
      const resp = await input.fetchImpl(`${input.baseClean}${endpoint}`, {
        method: 'GET',
        redirect: 'error',
        headers: input.headers,
        signal: AbortSignal.timeout(OPENCODE_CONTROL_TIMEOUT_MS),
      });
      const headerLimits = extractOpenCodeRateLimitHeaders(resp.headers, resp.status);
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        if (headerLimits) return headerLimits;
        if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
          continue;
        }
        return undefined;
      }
      const rawJson = await readBoundedJsonStrict(resp, MAX_CONTROL_JSON_BYTES, 'OpenCode usage');
      const parsed = parseOpenCodeUsageJson(rawJson);
      if (parsed) return parsed;
      if (headerLimits) return headerLimits;
    } catch {
      // Try next endpoint
    }
  }
  return undefined;
}

/** Capability-negotiated OpenCode HTTP `steer` (`POST /session/:id/steer`). */
export async function steerOpenCodeSessionHttp(input: {
  readonly baseClean: string;
  readonly encodedRemoteSessionId: string;
  readonly sessionId: string;
  readonly prompt: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly fetchImpl: OpenCodeControlFetchLike;
  readonly childExitSignal: AbortSignal;
}): Promise<void> {
  const trimmed = input.prompt.trim();
  if (!trimmed) {
    throw new Error('Steer message cannot be empty');
  }
  const signal = AbortSignal.any([
    AbortSignal.timeout(OPENCODE_CONTROL_TIMEOUT_MS),
    input.childExitSignal,
  ]);
  const resp = await input.fetchImpl(`${input.baseClean}/session/${input.encodedRemoteSessionId}/steer`, {
    method: 'POST',
    redirect: 'error',
    headers: input.headers,
    signal,
    body: JSON.stringify({
      parts: [{ type: 'text', text: trimmed }],
      prompt: trimmed,
    }),
  });
  if (resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return;
  }
  await resp.body?.cancel().catch(() => {});
  if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
    throw new Error(
      `OpenCode server does not support in-place steer for session "${input.sessionId}" (HTTP ${resp.status})`,
    );
  }
  throw new Error(`OpenCode steer failed for session "${input.sessionId}": HTTP ${resp.status}`);
}

/** Capability-negotiated OpenCode HTTP `rollback` (`POST /session/:id/rollback` -> `POST /session/:id/revert`). */
export async function rollbackOpenCodeSessionHttp(input: {
  readonly baseClean: string;
  readonly encodedRemoteSessionId: string;
  readonly sessionId: string;
  readonly turns: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly fetchImpl: OpenCodeControlFetchLike;
  readonly childExitSignal: AbortSignal;
}): Promise<boolean> {
  const signal = AbortSignal.any([
    AbortSignal.timeout(OPENCODE_CONTROL_TIMEOUT_MS),
    input.childExitSignal,
  ]);

  // 1. Try explicit `/session/:id/rollback` with `{ turns }`
  const rollbackResp = await input.fetchImpl(`${input.baseClean}/session/${input.encodedRemoteSessionId}/rollback`, {
    method: 'POST',
    redirect: 'error',
    headers: input.headers,
    signal,
    body: JSON.stringify({ turns: input.turns }),
  });
  if (rollbackResp.ok) {
    try {
      const raw = await readBoundedJsonStrict(rollbackResp, MAX_CONTROL_JSON_BYTES, 'OpenCode rollback');
      const rec = asRecord(raw);
      if (rec && rec['ok'] === false) return false;
      return true;
    } catch {
      return true;
    }
  }
  await rollbackResp.body?.cancel().catch(() => {});
  if (rollbackResp.status !== 404 && rollbackResp.status !== 405 && rollbackResp.status !== 501) {
    throw new Error(`OpenCode rollback failed for session "${input.sessionId}": HTTP ${rollbackResp.status}`);
  }

  // 2. Fallback to OpenCode native `/session/:id/revert`
  const revertResp = await input.fetchImpl(`${input.baseClean}/session/${input.encodedRemoteSessionId}/revert`, {
    method: 'POST',
    redirect: 'error',
    headers: input.headers,
    signal,
    body: JSON.stringify({ turns: input.turns }),
  });
  if (revertResp.ok) {
    try {
      const raw = await readBoundedJsonStrict(revertResp, MAX_CONTROL_JSON_BYTES, 'OpenCode revert');
      const rec = asRecord(raw);
      if (rec && rec['ok'] === false) return false;
      return true;
    } catch {
      return true;
    }
  }
  await revertResp.body?.cancel().catch(() => {});
  if (revertResp.status === 404 || revertResp.status === 405 || revertResp.status === 501) {
    return false;
  }
  throw new Error(`OpenCode revert failed for session "${input.sessionId}": HTTP ${revertResp.status}`);
}
