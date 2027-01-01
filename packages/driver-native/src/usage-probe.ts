import type { DriverUsageLimits, DriverUsageWindow } from '@goodvibes/driver-core';
import { parseRetryAfterMs } from './retry.ts';

/**
 * Header-based live rate-limit usage tracker for `NativeAgentDriver`:
 * Captures `anthropic-ratelimit-*`, `openai-ratelimit-*`, `x-ratelimit-*`, `ratelimit-*`,
 * and `retry-after` headers observed on a provider's HTTP responses and synthesizes `DriverUsageLimits` snapshots for `NativeAgentDriver.probeUsage()`.
 */

export interface ProviderRateLimitSnapshot {
  readonly providerId: string;
  readonly updatedAt: number;
  readonly statusCode?: number | undefined;
  readonly windows: readonly DriverUsageWindow[];
  /** The provider gives no numbers. All there is to know is that it refused a request. */
  readonly isFromRefusal?: boolean | undefined;
}

function clampPct(raw: number): number {
  return Math.max(0, Math.min(100, Math.round(raw)));
}

function parseNonNegNumber(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Parse reset headers across providers:
 * - ISO-8601 timestamps (Anthropic `anthropic-ratelimit-*-reset`)
 * - Unix epoch seconds or ms (`x-ratelimit-reset`)
 * - Go duration strings (`1s`, `6m0s`, `1h2m3s`, `500ms` — OpenAI `x-ratelimit-reset-*`)
 * - Delta seconds (`retry-after`)
 */
export function normalizeRateLimitResetHeader(
  rawHeader: string | null | undefined,
  now = Date.now(),
): string | undefined {
  if (!rawHeader) return undefined;
  const trimmed = rawHeader.trim();
  if (!trimmed) return undefined;

  // Go-style duration e.g. "500ms", "1s", "6m0s", "1h2m3.5s"
  const durationRe = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/i;
  const dm = durationRe.exec(trimmed);
  if (dm && (dm[1] || dm[2] || dm[3] || dm[4])) {
    const hours = dm[1] ? Number(dm[1]) : 0;
    const mins = dm[2] ? Number(dm[2]) : 0;
    const secs = dm[3] ? Number(dm[3]) : 0;
    const ms = dm[4] ? Number(dm[4]) : 0;
    const totalMs = Math.round(((hours * 3600) + (mins * 60) + secs) * 1000 + ms);
    if (Number.isFinite(totalMs) && totalMs >= 0) {
      return new Date(now + totalMs).toISOString();
    }
  }

  // Pure numeric: Unix epoch seconds (> 1e9) or delta seconds
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return undefined;
    if (num >= 1_000_000_000_000) {
      return new Date(Math.min(num, 8.64e15)).toISOString();
    }
    if (num >= 1_000_000_000) {
      return new Date(Math.min(num * 1000, 8.64e15)).toISOString();
    }
    return new Date(now + Math.round(num * 1000)).toISOString();
  }

  // ISO-8601 or HTTP-date
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return new Date(parsedDate).toISOString();
  }
  return undefined;
}

function buildWindow(
  label: string,
  limitRaw: string | null,
  remainingRaw: string | null,
  resetRaw: string | null,
  now: number,
): DriverUsageWindow | undefined {
  const limit = parseNonNegNumber(limitRaw);
  const remaining = parseNonNegNumber(remainingRaw);
  if (limit === undefined || limit <= 0 || remaining === undefined) return undefined;
  const usedPct = clampPct(((limit - Math.min(remaining, limit)) / limit) * 100);
  const resetsAt = normalizeRateLimitResetHeader(resetRaw, now);
  return {
    label,
    usedPct,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** The limits a provider gives numbers for. */
function windowsWithNumbers(prefix: string, headers: Headers, now: number): DriverUsageWindow[] {
  const windows: DriverUsageWindow[] = [];
  const push = (w: DriverUsageWindow | undefined): void => {
    if (w) windows.push(w);
  };

  // 1. Anthropic headers
  push(buildWindow(
    `${prefix} requests`,
    headers.get('anthropic-ratelimit-requests-limit'),
    headers.get('anthropic-ratelimit-requests-remaining'),
    headers.get('anthropic-ratelimit-requests-reset'),
    now,
  ));
  push(buildWindow(
    `${prefix} tokens`,
    headers.get('anthropic-ratelimit-tokens-limit'),
    headers.get('anthropic-ratelimit-tokens-remaining'),
    headers.get('anthropic-ratelimit-tokens-reset'),
    now,
  ));
  push(buildWindow(
    `${prefix} input tokens`,
    headers.get('anthropic-ratelimit-input-tokens-limit'),
    headers.get('anthropic-ratelimit-input-tokens-remaining'),
    headers.get('anthropic-ratelimit-input-tokens-reset'),
    now,
  ));
  push(buildWindow(
    `${prefix} output tokens`,
    headers.get('anthropic-ratelimit-output-tokens-limit'),
    headers.get('anthropic-ratelimit-output-tokens-remaining'),
    headers.get('anthropic-ratelimit-output-tokens-reset'),
    now,
  ));

  // 2. OpenAI (`openai-ratelimit-*` and `x-ratelimit-*-requests`/`tokens`)
  if (windows.length === 0) {
    push(buildWindow(
      `${prefix} requests`,
      headers.get('openai-ratelimit-limit-requests') ?? headers.get('x-ratelimit-limit-requests'),
      headers.get('openai-ratelimit-remaining-requests') ?? headers.get('x-ratelimit-remaining-requests'),
      headers.get('openai-ratelimit-reset-requests') ?? headers.get('x-ratelimit-reset-requests'),
      now,
    ));
    push(buildWindow(
      `${prefix} tokens`,
      headers.get('openai-ratelimit-limit-tokens') ?? headers.get('x-ratelimit-limit-tokens'),
      headers.get('openai-ratelimit-remaining-tokens') ?? headers.get('x-ratelimit-remaining-tokens'),
      headers.get('openai-ratelimit-reset-tokens') ?? headers.get('x-ratelimit-reset-tokens'),
      now,
    ));
  }

  // 3. Generic `x-ratelimit-*` or standard `ratelimit-*`
  if (windows.length === 0) {
    push(buildWindow(
      `${prefix} rate limit`,
      headers.get('x-ratelimit-limit') ?? headers.get('ratelimit-limit'),
      headers.get('x-ratelimit-remaining') ?? headers.get('ratelimit-remaining'),
      headers.get('x-ratelimit-reset') ?? headers.get('ratelimit-reset'),
      now,
    ));
  }
  return windows;
}

/** Extract provider rate-limit windows from HTTP response headers. */
export function extractRateLimitWindowsFromHeaders(
  providerId: string,
  headers: Headers,
  statusCode?: number,
  now = Date.now(),
): DriverUsageWindow[] {
  const prefix = providerId.trim().toLowerCase() || 'provider';
  const windows = windowsWithNumbers(prefix, headers, now);

  // Explicit `retry-after` on HTTP 429 (or when no numeric limit headers were present)
  const retryAfterHeader = headers.get('retry-after');
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, now);
  if (windows.length === 0 && (statusCode === 429 || retryAfterMs !== undefined)) {
    const resetsAt = retryAfterMs !== undefined ? new Date(now + retryAfterMs).toISOString() : undefined;
    windows.push({
      label: `${prefix} rate limit`,
      usedPct: 100,
      ...(resetsAt ? { resetsAt } : {}),
    });
  } else if (statusCode === 429 && retryAfterMs !== undefined && windows.length > 0) {
    const resetsAt = new Date(now + retryAfterMs).toISOString();
    const first = windows[0]!;
    if (!first.resetsAt) {
      windows[0] = { ...first, resetsAt };
    }
  }

  return windows;
}

export class HeaderRateLimitTracker {
  private readonly snapshots = new Map<string, ProviderRateLimitSnapshot>();
  private readonly maxEntries: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;

  constructor(options?: {
    readonly maxEntries?: number | undefined;
    readonly maxAgeMs?: number | undefined;
    readonly now?: (() => number) | undefined;
  }) {
    this.maxEntries = Math.max(8, options?.maxEntries ?? 128);
    this.maxAgeMs = Math.max(1_000, options?.maxAgeMs ?? 60 * 60_000);
    this.now = options?.now ?? (() => Date.now());
  }

  /** Record rate-limit headers from an observed HTTP response and return a live `DriverUsageLimits` if any headers matched. */
  recordResponseHeaders(
    providerId: string,
    headers: Headers,
    statusCode?: number,
  ): DriverUsageLimits | undefined {
    const now = this.now();
    const normalizedProvider = providerId.trim().toLowerCase() || 'provider';
    const windows = extractRateLimitWindowsFromHeaders(normalizedProvider, headers, statusCode, now);
    if (windows.length === 0) {
      const isAnswered = statusCode !== undefined && statusCode >= 200 && statusCode < 300;
      if (isAnswered && this.snapshots.get(normalizedProvider)?.isFromRefusal) this.snapshots.delete(normalizedProvider);
      return undefined;
    }

    if (this.snapshots.size >= this.maxEntries && !this.snapshots.has(normalizedProvider)) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest !== undefined) this.snapshots.delete(oldest);
    }
    this.snapshots.set(normalizedProvider, {
      providerId: normalizedProvider,
      updatedAt: now,
      ...(statusCode !== undefined ? { statusCode } : {}),
      windows,
      isFromRefusal: windowsWithNumbers(normalizedProvider, headers, now).length === 0,
    });
    return {
      driverId: 'native',
      available: true,
      partial: true,
      summary: windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · '),
      windows,
    };
  }

  /** Says until when a provider is left alone that refused a request without saying for how long. */
  refusedUntil(providerId: string, until: number): void {
    const key = providerId.trim().toLowerCase() || 'provider';
    const snapshot = this.snapshots.get(key);
    if (!snapshot?.isFromRefusal) return;
    const resetsAt = new Date(until).toISOString();
    this.snapshots.set(key, { ...snapshot, windows: snapshot.windows.map((window) => ({ resetsAt, ...window })) });
  }

  /** Return all fresh snapshots (optionally only that of `providerId`). What is over by its time is not used up any more. */
  getSnapshots(filter?: {
    readonly providerId?: string | undefined;
  }): readonly ProviderRateLimitSnapshot[] {
    const now = this.now();
    const targetProv = filter?.providerId?.trim().toLowerCase();
    const isOver = ({ resetsAt }: DriverUsageWindow): boolean => resetsAt !== undefined && Date.parse(resetsAt) <= now;
    const out: ProviderRateLimitSnapshot[] = [];
    for (const [k, snap] of this.snapshots.entries()) {
      if (now - snap.updatedAt > this.maxAgeMs || (snap.isFromRefusal && snap.windows.every(isOver))) {
        this.snapshots.delete(k);
        continue;
      }
      if (targetProv && snap.providerId !== targetProv) continue;
      out.push({ ...snap, windows: snap.windows.map((window) => (isOver(window) ? { label: window.label, usedPct: 0 } : window)) });
    }
    return out;
  }

  /** Build a `DriverUsageLimits` payload for `NativeAgentDriver.probeUsage()`. */
  toDriverUsageLimits(filter?: {
    readonly providerId?: string | undefined;
  }): DriverUsageLimits {
    const fresh = this.getSnapshots(filter);
    const windows = fresh.flatMap((s) => s.windows);
    if (windows.length === 0) {
      return {
        driverId: 'native',
        available: false,
        summary: 'Rate-limit usage populates automatically from provider response headers',
        windows: [],
      };
    }
    return {
      driverId: 'native',
      available: true,
      partial: true,
      summary: windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · '),
      windows,
    };
  }

  clear(): void {
    this.snapshots.clear();
  }
}
