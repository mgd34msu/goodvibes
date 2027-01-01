/**
 * What a machine with an earlier version (up to 4.4.0) fetches from a Telegram bot.
 *
 * It asks for all that waits every five seconds, whether it is the one that answers or not, and by asking the next time
 * it makes Telegram forget what it got. It tells nobody. But while a message waits, every machine that asks gets it, so
 * this one looks at what waits all the time: what is gone was fetched by the other one a round before.
 */
import { TELEGRAM_POLL_MS } from './telegram-poll-lease.ts';

/** A round of the other machine takes longer by what it needs to ask and to go through the messages. */
const ROUND_MS = TELEGRAM_POLL_MS + 1_000;
/** So long after it has asked, and before it asks again, nothing that happens could also have come before that. */
const CLEAR_MS = 1_500;

export interface TimeSpan {
  readonly from: number;
  readonly to: number;
}

interface Waiting {
  readonly id: number;
  readonly update: unknown;
  readonly came: TimeSpan;
  /** When the other machine has got it, once that is known. */
  fetched?: TimeSpan;
  /** It is settled which machine answers it. */
  isSettled: boolean;
}

/** When the other machine has asked last, as far as that has shown. */
interface AskedThere extends TimeSpan {
  /** What Telegram gives out for the first time when it is asked here from then on has come after that. */
  readonly seenAt: number;
  /** Nothing came in just that time, of which nobody knows whether it was before or after. */
  readonly isClear: boolean;
}

export interface FetchedUpdate {
  readonly update: unknown;
  /** `since`: when it came. A machine that was started anew knows from before how far it had got, and doesn't fetch it twice. */
  readonly fetched: TimeSpan & { readonly since: number };
}

export class EarlierFetches {
  private readonly waiting = new Map<number, Waiting>();
  private askedAt: number | undefined;
  private askedThere: AskedThere | undefined;
  private readonly watchers = new Set<{ readonly isReached: () => boolean; readonly resolve: () => void }>();

  /**
   * Telegram was asked at `askedAt`, and these updates wait there; `isAll` when no more do. Gives back those that another
   * machine has fetched, unless they were settled. That was a round before they were gone, unless there are several such
   * machines: then one may have made Telegram forget what another has only just got.
   */
  saw(updates: ReadonlyMap<number, unknown>, isAll: boolean, askedAt: number, isOnlyOne: boolean): readonly FetchedUpdate[] {
    const now = Date.now();
    const before = this.askedAt ?? 0;
    this.askedAt = askedAt;
    const first = Math.min(...updates.keys());
    const gone = [...this.waiting.values()].filter(({ id }) => !updates.has(id) && (isAll || id < first));
    for (const { id } of gone) this.waiting.delete(id);
    if (gone.length > 0 && isOnlyOne) {
      this.askedThere = { from: before, to: now, seenAt: askedAt, isClear: [...updates.keys()].every((id) => this.waiting.has(id)) };
      // By asking it has got everything that still waits, as far as that came before.
      if (isAll) for (const waiting of this.waiting.values()) waiting.fetched ??= { from: before, to: now };
    }
    for (const [id, update] of updates) if (!this.waiting.has(id)) this.waiting.set(id, { id, update, came: { from: before, to: now }, isSettled: false });
    return gone.flatMap(({ update, came, fetched, isSettled }) => {
      if (isSettled) return [];
      const to = Math.max(came.from, isOnlyOne ? now - TELEGRAM_POLL_MS : now);
      return [{ update, fetched: { ...(fetched ?? { from: Math.min(to, Math.max(came.from, before - ROUND_MS)), to }), since: came.from } }];
    });
  }

  /** When the other machine, which led until then, got one that waits; undefined when it surely has not got it while it led. */
  fetchedThere({ came, fetched }: Pick<Waiting, 'came' | 'fetched'>, ledUntil: number): (TimeSpan & { readonly isUnsure?: true }) | undefined {
    if (came.from >= ledUntil) return undefined;
    if (fetched) return fetched;
    const { askedThere } = this;
    if (askedThere && came.from >= askedThere.seenAt && ledUntil < askedThere.from + TELEGRAM_POLL_MS) return undefined;
    return { from: came.from, to: Math.max(came.to, ledUntil), isUnsure: true };
  }

  /** This machine makes Telegram forget everything below this number. */
  forgets(next: number): void {
    for (const id of this.waiting.keys()) if (id < next) this.waiting.delete(id);
  }

  /** Nothing is known of what waits any more. */
  clear(): void {
    this.waiting.clear();
    this.askedAt = undefined;
    this.askedThere = undefined;
    this.looked(true);
  }

  /** What waits and is not settled, in order. */
  open(): readonly Pick<Waiting, 'id' | 'update' | 'came' | 'fetched'>[] {
    return [...this.waiting.values()].filter(({ isSettled }) => !isSettled).sort((a, b) => a.id - b.id);
  }

  settle(id: number): void {
    const waiting = this.waiting.get(id);
    if (waiting) waiting.isSettled = true;
  }

  /** Everything below this number is settled; undefined when nothing that waits is. */
  settledBelow(): number | undefined {
    const ids = [...this.waiting.keys()].sort((a, b) => a - b);
    const open = ids.findIndex((id) => !this.waiting.get(id)!.isSettled);
    const last = open < 0 ? ids.at(-1) : ids[open - 1];
    return last === undefined ? undefined : last + 1;
  }

  /** After Telegram was asked. With `isEnd`, it isn't for now. */
  looked(isEnd = false): void {
    for (const watcher of this.watchers) {
      if (!isEnd && !watcher.isReached()) continue;
      this.watchers.delete(watcher);
      watcher.resolve();
    }
  }

  /**
   * Settles when it is clear which messages the other machine has got: none waits, or it has just asked and doesn't do so
   * again for a while. When that doesn't come about for long, it settles all the same.
   */
  async whenClear(): Promise<void> {
    const since = Date.now();
    await this.until(() => this.isLeftWaiting() || this.hasJustAsked() || Date.now() - since > 3 * ROUND_MS);
  }

  private hasJustAsked(): boolean {
    const { askedThere } = this;
    const now = Date.now();
    return askedThere?.isClear === true && now >= askedThere.to + CLEAR_MS && now <= askedThere.from + TELEGRAM_POLL_MS - CLEAR_MS;
  }

  /** Settles when the other machine has asked for everything that waits now, and that is gone. */
  async whenFetched(): Promise<void> {
    const since = Date.now();
    await this.until(() => this.isLeftWaiting(since) || Date.now() - since > 2 * ROUND_MS);
  }

  /** Whether it matters now to notice at once when the other machine asks. */
  isWatched(): boolean {
    return this.watchers.size > 0 || !this.isLeftWaiting();
  }

  /** Whether another machine would have fetched all that came until then and still waits, if there was one that does. */
  private isLeftWaiting(until = Infinity): boolean {
    const now = Date.now();
    return [...this.waiting.values()].every(({ came }) => came.from > until || now - came.to > 2 * ROUND_MS);
  }

  private until(isReached: () => boolean): Promise<void> {
    return new Promise((resolve) => { this.watchers.add({ isReached, resolve }); });
  }
}
