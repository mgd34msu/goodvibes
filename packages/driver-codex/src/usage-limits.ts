import { limitReachedText, usedUpLimit, type DriverUsageLimits, type DriverUsageWindow } from '@goodvibes/driver-core';

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function resetTime(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.trim() || undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  const ms = raw < 1e12 ? raw * 1000 : raw;
  return ms <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}

const HOUR = 60;
const DAY = 24 * HOUR;
const NAMED_LENGTHS = [[5 * HOUR, 'session'], [DAY, 'daily'], [7 * DAY, 'weekly'], [30 * DAY, 'monthly'], [365 * DAY, 'yearly']] as const;

/** What a limit of this many minutes is called. Codex counts a little over or under, and months differ. */
function limitName(minutes: number): string {
  const name = NAMED_LENGTHS.find(([length]) => Math.abs(minutes - length) <= length / 10)?.[1];
  return name ?? (minutes < 2 * DAY ? `${Math.max(1, Math.round(minutes / HOUR))}-hour` : `${Math.round(minutes / DAY)}-day`);
}

/** The windows of a Codex rate limit snapshot. Which limits an account has depends on its plan: a month can be the first. */
export function codexUsageLimits(snapshot: Readonly<Record<string, unknown>>): DriverUsageLimits {
  const windows: DriverUsageWindow[] = [];
  for (const [key, usualName] of [['primary', 'session'], ['secondary', 'weekly']] as const) {
    const w = asRecord(snapshot[key]);
    const used = w?.['usedPercent'] ?? w?.['used_percent'];
    if (!w || typeof used !== 'number' || !Number.isFinite(used)) continue;
    const resetsAt = resetTime(w['resetsAt'] ?? w['resets_at']);
    const minutes = w['windowDurationMins'] ?? w['window_minutes'];
    const isLengthKnown = typeof minutes === 'number' && minutes > 0;
    windows.push({
      label: isLengthKnown ? limitName(minutes) : usualName,
      usedPct: Math.max(0, Math.min(100, Math.round(used))),
      ...(isLengthKnown ? { durationMinutes: minutes } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return {
    driverId: 'codex',
    available: windows.length > 0,
    summary: windows.length > 0 ? windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ') : 'Codex named no limits',
    windows,
  };
}

/** The account's limits as Codex tells them while it works. A notice names only what has changed. */
export class CodexAccountLimits {
  private readonly told: Record<string, unknown> = {};

  /** All that is known with this notice; undefined for one about the limit of a single model. */
  take(notice: unknown): DriverUsageLimits | undefined {
    const update = asRecord(notice);
    if (!update || (update['limitId'] && update['limitId'] !== 'codex')) return undefined;
    for (const window of ['primary', 'secondary']) {
      if (update[window] !== undefined) this.told[window] = update[window];
    }
    return { ...codexUsageLimits(this.told), partial: true };
  }

  /** The error of a reply that a limit has ended. Codex itself never says which one, and names a time without its zone. */
  reachedError(reason: string): Error {
    return new Error(`Codex rate/quota limit reached: ${limitReachedText(reason, usedUpLimit(codexUsageLimits(this.told).windows))}`);
  }
}

/** Codex's own code for a reached limit, which its text does not always name. */
export function isCodexLimitError(error: Readonly<Record<string, unknown>> | undefined): boolean {
  const info = error?.['codexErrorInfo'];
  return info === 'usageLimitExceeded' || info === 'rateLimitExceeded'
    || asRecord(asRecord(info)?.['responseTooManyFailedAttempts'])?.['httpStatusCode'] === 429;
}
