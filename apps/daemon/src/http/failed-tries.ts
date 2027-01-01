import { createHash } from 'node:crypto';
import { RELAY_CODE_HEADER } from '../opt-in-ports.ts';
import { hasRelayedHeader, isLoopbackAddress } from '../auth-principals.ts';

/** Who tries something that is open to everybody. */
export interface Caller {
  readonly key: string;
  readonly isRelayed: boolean;
  /** Not when everybody who comes the same way counts as one, as behind a web server that names no address. */
  readonly isOne: boolean;
}

/** Longer than any address. What somebody makes up is cut. */
const MAX_ADDRESS_CHARS = 64;

/**
 * The address a web server in front of GoodVibes names as the one a request comes from. Each server adds the address it was
 * asked from at the end, so what comes before that can be made up, and so can all of it where a server hands on what it got.
 */
function forwardedAddress(headers: Headers): string | undefined {
  const named = (headers.get('x-forwarded-for') ?? '').split(',').map((one) => one.trim()).filter((one) => one && !isLoopbackAddress(one)).at(-1)
    ?? ['cf-connecting-ip', 'true-client-ip', 'x-real-ip'].map((name) => headers.get(name)?.trim()).find(Boolean)
    ?? headers.get('forwarded')?.match(/^(?:.*[;,\s])?for="?([^";,\s]+)/i)?.[1];
  return named?.slice(0, MAX_ADDRESS_CHARS);
}

/**
 * Whom a try counts for. What comes through a web server on this computer counts for the address that one names, and never
 * for this computer itself.
 */
export function callerOf(request: {
  readonly headers: Headers;
  readonly remoteAddress: string;
  readonly cameThroughRelay: boolean;
  readonly isDirectFromHere: boolean;
}): Caller {
  const { headers, remoteAddress, cameThroughRelay, isDirectFromHere } = request;
  const relayCode = headers.get(RELAY_CODE_HEADER)?.trim() ?? '';
  if (relayCode) return { key: `relay:${createHash('sha256').update(relayCode, 'utf8').digest('hex')}`, isRelayed: true, isOne: true };
  if (cameThroughRelay || hasRelayedHeader(headers)) return { key: 'relay:anonymous', isRelayed: true, isOne: false };
  const from = remoteAddress || 'unknown';
  const address = isDirectFromHere ? undefined : forwardedAddress(headers);
  if (address) return { key: `${from} for ${address}`, isRelayed: false, isOne: true };
  const isOne = isDirectFromHere || !isLoopbackAddress(from);
  return { key: isOne ? from : `${from} for somebody`, isRelayed: false, isOne };
}

/** Counts what failed, for each caller apart, and nothing that went well. So nobody is kept out by what others try. */
export class FailedTries {
  private readonly triesOf = new Map<string, readonly number[]>();

  constructor(private readonly limit: { readonly max: number; readonly withinMs: number; readonly maxCallers: number }) {}

  /** In how many seconds the next try is taken; nothing when it is taken now. */
  secondsToWait(key: string, now: number): number | undefined {
    const recent = this.recent(key, now);
    const mustPass = recent.at(-this.limit.max);
    if (mustPass === undefined) return undefined;
    this.keep(key, recent);
    return Math.max(1, Math.ceil((mustPass + this.limit.withinMs - now) / 1_000));
  }

  count(key: string, now: number): void {
    this.keep(key, [...this.recent(key, now).slice(-this.limit.max), now]);
  }

  forget(key: string): void {
    this.triesOf.delete(key);
  }

  private recent(key: string, now: number): readonly number[] {
    return (this.triesOf.get(key) ?? []).filter((at) => now - at < this.limit.withinMs);
  }

  /** At the end, so that whoever hasn't tried for the longest time goes first. */
  private keep(key: string, tries: readonly number[]): void {
    this.triesOf.delete(key);
    const [oldest] = this.triesOf.keys();
    if (oldest !== undefined && this.triesOf.size >= this.limit.maxCallers) this.triesOf.delete(oldest);
    this.triesOf.set(key, tries);
  }
}
