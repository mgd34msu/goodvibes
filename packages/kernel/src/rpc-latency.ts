export interface RpcMethodLatencyStats {
  readonly count: number;
  readonly errors: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export interface RpcLatencySnapshot {
  readonly global: RpcMethodLatencyStats;
  readonly byMethod: Readonly<Record<string, RpcMethodLatencyStats>>;
}

export interface RpcLatencyTrackerOptions {
  readonly windowSize?: number | undefined;
  readonly maxMethods?: number | undefined;
}

export const DEFAULT_RPC_LATENCY_WINDOW_SIZE = 256;
export const DEFAULT_RPC_LATENCY_MAX_METHODS = 512;

class LatencyRingBucket {
  private readonly samples: Float64Array;
  private writeIndex = 0;
  private sampleCount = 0;
  private totalCount = 0;
  private totalErrors = 0;

  constructor(private readonly capacity: number) {
    this.samples = new Float64Array(capacity);
  }

  record(durationMs: number, isError: boolean): void {
    const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.samples[this.writeIndex] = safeMs;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    if (this.sampleCount < this.capacity) {
      this.sampleCount += 1;
    }
    this.totalCount += 1;
    if (isError) {
      this.totalErrors += 1;
    }
  }

  snapshot(): RpcMethodLatencyStats {
    if (this.sampleCount === 0) {
      return {
        count: this.totalCount,
        errors: this.totalErrors,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0,
        maxMs: 0,
      };
    }
    const sorted = new Float64Array(this.sampleCount);
    for (let i = 0; i < this.sampleCount; i += 1) {
      sorted[i] = this.samples[i]!;
    }
    sorted.sort();
    const n = sorted.length;
    const atPercentile = (p: number): number => {
      const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
      return sorted[idx]!;
    };
    return {
      count: this.totalCount,
      errors: this.totalErrors,
      p50Ms: atPercentile(50),
      p95Ms: atPercentile(95),
      p99Ms: atPercentile(99),
      maxMs: sorted[n - 1]!,
    };
  }

  reset(): void {
    this.writeIndex = 0;
    this.sampleCount = 0;
    this.totalCount = 0;
    this.totalErrors = 0;
  }
}

function setSafeProp<V>(target: Record<string, V>, key: string, value: V): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

/**
 * Bounded ring-buffer RPC latency tracker maintaining a rolling window of
 * `windowSize` (default 256) duration samples globally and per RPC method.
 */
export class RpcLatencyTracker {
  private readonly windowSize: number;
  private readonly maxMethods: number;
  private readonly globalBucket: LatencyRingBucket;
  private readonly methodBuckets = new Map<string, LatencyRingBucket>();

  constructor(options?: RpcLatencyTrackerOptions) {
    const rawWindow = options?.windowSize ?? DEFAULT_RPC_LATENCY_WINDOW_SIZE;
    this.windowSize = Number.isInteger(rawWindow) && rawWindow > 0
      ? rawWindow
      : DEFAULT_RPC_LATENCY_WINDOW_SIZE;
    const rawMaxMethods = options?.maxMethods ?? DEFAULT_RPC_LATENCY_MAX_METHODS;
    this.maxMethods = Number.isInteger(rawMaxMethods) && rawMaxMethods > 0
      ? rawMaxMethods
      : DEFAULT_RPC_LATENCY_MAX_METHODS;
    this.globalBucket = new LatencyRingBucket(this.windowSize);
  }

  record(method: string, durationMs: number, isError: boolean): void {
    this.globalBucket.record(durationMs, isError);
    let bucket = this.methodBuckets.get(method);
    if (!bucket) {
      if (this.methodBuckets.size >= this.maxMethods) {
        const oldestKey = this.methodBuckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.methodBuckets.delete(oldestKey);
        }
      }
      bucket = new LatencyRingBucket(this.windowSize);
      this.methodBuckets.set(method, bucket);
    } else {
      // Refresh LRU order
      this.methodBuckets.delete(method);
      this.methodBuckets.set(method, bucket);
    }
    bucket.record(durationMs, isError);
  }

  getSnapshot(): RpcLatencySnapshot {
    const byMethod: Record<string, RpcMethodLatencyStats> = {};
    for (const [method, bucket] of this.methodBuckets.entries()) {
      setSafeProp(byMethod, method, bucket.snapshot());
    }
    return {
      global: this.globalBucket.snapshot(),
      byMethod,
    };
  }

  reset(): void {
    this.globalBucket.reset();
    this.methodBuckets.clear();
  }
}
