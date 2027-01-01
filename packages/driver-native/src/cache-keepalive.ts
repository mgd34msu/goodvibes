/**
 * A provider keeps the conversation it was sent for a while, and takes a fraction of the price for it when it comes
 * again in that time. While nothing is sent, it is read there once more in time, for as long as that is cheaper than
 * to have it all stored anew.
 */
import { unrefTimer } from '@goodvibes/contracts';
import { modelKey } from '@goodvibes/driver-core/price-list';
import { ProviderHttpError } from './retry.ts';

const MINUTE = 60_000;
/** After a failure it is tried again, until the conversation is forgotten. */
const AGAIN_AFTER_MS = 20_000;

/** How a provider keeps a conversation. Both times count from the beginning of the last request. */
export interface Keeping {
  readonly lifetimeMs: number;
  readonly everyMs: number;
  /** Less than that is not kept. */
  readonly leastTokens: number;
}

const FIVE_MINUTES = { lifetimeMs: 5 * MINUTE, everyMs: 4 * MINUTE };
/** From this day on, Google keeps a conversation longer each time it is read. */
const GOOGLE_RENEWS_FROM = Date.UTC(2027, 0, 12);

/** Undefined for a model whose provider keeps a conversation for hours by itself, doesn't say how long it does, or doesn't keep it longer when it is read. */
export function keepingOf(provider: string, model: string, now: number): Keeping | undefined {
  const name = modelKey(model);
  switch (provider) {
    case 'anthropic':
      return { ...FIVE_MINUTES, leastTokens: 512 };
    case 'openai':
    case 'openai-codex': {
      const [, major = '0', minor = '0'] = /^gpt-(\d+)(?:-(\d{1,2})(?=-|$))?/.exec(name) ?? [];
      return Number(major) * 100 + Number(minor) >= 506 ? { lifetimeMs: 30 * MINUTE, everyMs: 25 * MINUTE, leastTokens: 1_024 } : undefined;
    }
    case 'google':
      return /^gemini-(?:[4-9]|helium)(?=-|$)/.test(name) && now >= GOOGLE_RENEWS_FROM ? { ...FIVE_MINUTES, leastTokens: 6_200 } : undefined;
    default:
      return undefined;
  }
}

export interface KeepaliveSettings {
  readonly isOn: boolean;
  /** How often at least, in minutes. The provider decides when it is left out. */
  readonly everyMinutes?: number | undefined;
  /** For how long after the last answer at most, in minutes. It goes on for as long as it pays when it is left out. */
  readonly atMostMinutes?: number | undefined;
  /** No more once the chat has cost that much, in US dollars. */
  readonly budgetUsd?: number | undefined;
}

/** A request that was answered. Its costs are all in the same unit. */
export interface KeptRequest {
  readonly keeping: Keeping;
  readonly startedAt: number;
  /** What it costs when the provider still has it. */
  readonly readCost: number;
  /** What it costs when it has to be stored anew. */
  readonly storeCost: number;
  /** Has the provider read it once more, without an answer to it. Gives what that cost, or nothing when it can't be read any more. */
  readonly readAgain: (signal: AbortSignal) => Promise<number | undefined>;
}

const isRefusal = (error: unknown): boolean =>
  error instanceof ProviderHttpError && error.statusCode >= 400 && error.statusCode < 500 && ![408, 409, 429].includes(error.statusCode);

export class CacheKeepalive {
  #kept: KeptRequest | undefined;
  #readAt = 0;
  #spent = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #reading: AbortController | undefined;
  #isPaused = false;

  constructor(
    private readonly settings: () => KeepaliveSettings,
    private readonly now: () => number = Date.now,
  ) {}

  /** From now on this is the request to be kept, until the next one is answered. */
  keep(request: KeptRequest | undefined): void {
    this.#end();
    this.#kept = request;
    this.#readAt = request?.startedAt ?? 0;
    this.#spent = 0;
    this.#isPaused = false;
    this.schedule();
  }

  /** Another request is on its way, which the provider reads in place of the one that is kept. */
  pause(): void {
    this.#end();
    this.#isPaused = true;
  }

  /** The other request got no answer. */
  goOn(): void {
    if (!this.#isPaused) return;
    this.#isPaused = false;
    this.schedule();
  }

  /** The next request begins differently, or there is none. */
  forget(): void {
    this.#end();
    this.#kept = undefined;
  }

  /** Also when the settings have changed. */
  schedule(): void {
    if (this.#reading) return;
    const { everyMinutes = Infinity } = this.settings();
    const every = Math.min(this.#kept?.keeping.everyMs ?? 0, everyMinutes * MINUTE);
    this.#readIn(this.#readAt + every - this.now());
  }

  #end(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#reading?.abort();
    this.#reading = undefined;
  }

  #readIn(ms: number): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#kept || this.#isPaused || !this.settings().isOn) return;
    this.#timer = setTimeout(() => void this.read(), Math.max(0, ms));
    unrefTimer(this.#timer);
  }

  /** Whether the provider still has it, and it is cheaper to have it read once more now and with the next message than to have it stored anew. */
  #paysOff({ keeping, startedAt, readCost, storeCost }: KeptRequest, now: number): boolean {
    const { atMostMinutes = Infinity } = this.settings();
    return now - this.#readAt < keeping.lifetimeMs && now - startedAt <= atMostMinutes * MINUTE && this.#spent + 2 * readCost <= storeCost;
  }

  async read(): Promise<void> {
    const kept = this.#kept;
    const now = this.now();
    if (!kept || this.#reading) return;
    if (!this.#paysOff(kept, now)) {
      this.forget();
      return;
    }
    const reading = new AbortController();
    this.#reading = reading;
    let hasFailed = false;
    try {
      const cost = await kept.readAgain(reading.signal);
      if (this.#reading !== reading) return;
      if (cost === undefined) this.#kept = undefined;
      else {
        this.#spent += cost;
        this.#readAt = now;
      }
    } catch (error) {
      if (this.#reading !== reading) return;
      if (isRefusal(error)) this.#kept = undefined;
      hasFailed = true;
    }
    this.#reading = undefined;
    if (hasFailed) this.#readIn(AGAIN_AFTER_MS);
    else this.schedule();
  }
}
