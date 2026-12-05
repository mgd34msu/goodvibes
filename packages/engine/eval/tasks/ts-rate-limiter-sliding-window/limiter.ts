export interface LimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterMs: number;
}

export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, nowMs: number): LimitDecision {
    const list = this.hits.get(key) ?? [];
    const cutoff = nowMs - this.windowMs;
    const recent = list.filter((ts) => ts >= cutoff);
    if (recent.length > this.maxRequests) {
      return { allowed: false, remaining: 0, retryAfterMs: this.windowMs };
    }
    recent.push(nowMs);
    this.hits.set(key, recent);
    return { allowed: true, remaining: this.maxRequests - recent.length, retryAfterMs: 0 };
  }
}
