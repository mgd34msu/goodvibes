/**
 * Minimal structural `RelaySocket` port, bounded LRU `AddressRateLimiter`, and shared socket
 * backpressure sizing helpers for the zero-knowledge rendezvous relay.
 *
 * Uses a minimal structural `RelaySocket` port so both real loopback/TLS WebSockets AND deterministic
 * in-memory pipes work identically with zero sleeps in isolated unit tests.
 */

export interface RelaySocket {
  readonly remoteAddress?: string | undefined;
  sendText(data: string): void;
  sendBinary(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onText(cb: (data: string) => void): void;
  onBinary(cb: (data: Uint8Array) => void): void;
  onClose(cb: (code?: number, reason?: string) => void): void;
  /** Optional queued outbound byte count for backpressure accounting and cross-pipe isolation. */
  getBufferedAmount?(): number;
  /** Optional callback invoked when outbound socket send buffer drains. */
  onDrain?(cb: () => void): void;
}

export const MAX_RATE_LIMITER_IPS = 10_000;

export class AddressRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  get trackedAddresses(): number {
    return this.buckets.size;
  }

  allow(ip: string): boolean {
    const now = this.nowFn();
    const existing = this.buckets.get(ip);
    if (!existing || existing.resetAt <= now) {
      if (existing) this.buckets.delete(ip);
      if (this.buckets.size >= MAX_RATE_LIMITER_IPS) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      this.buckets.set(ip, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    // Move active IP to tail so Map iteration order preserves true LRU recency
    this.buckets.delete(ip);
    this.buckets.set(ip, existing);
    if (existing.count >= this.limit) return false;
    existing.count += 1;
    return true;
  }
}

export const DEFAULT_DAEMON_CONTROL_HEADROOM_BYTES = 128 * 1024;
export const DEFAULT_SOCKET_BACKPRESSURE_EXTRA_BYTES = 64 * 1024;
export const DEFAULT_DAEMON_OUTBOUND_BACKPRESSURE_BYTES = 2 * 1024 * 1024;

export function resolveSocketBackpressureLimit(
  maxMessageBytes: number,
  explicitBackpressureLimit?: number | undefined,
): number {
  if (explicitBackpressureLimit !== undefined) {
    return Math.max(256 * 1024, explicitBackpressureLimit);
  }
  // Ensure softBinaryLimit (= socketBackpressureLimit - DEFAULT_DAEMON_CONTROL_HEADROOM_BYTES)
  // always fits at least a full maxMessageBytes + 16B pipeId wire frame with headroom.
  return Math.max(
    1024 * 1024,
    maxMessageBytes + DEFAULT_DAEMON_CONTROL_HEADROOM_BYTES + DEFAULT_SOCKET_BACKPRESSURE_EXTRA_BYTES,
  );
}
