/** Whether this machine is the one that answers the messages of a Telegram bot, when others that fetch them too can't be asked. */

/** How often a bot is asked for messages, when Telegram can't let the request wait until there is one. */
export const TELEGRAM_POLL_MS = 5_000;
/** So long Telegram lets a request wait. When nothing at all comes for a minute, the connection counts as broken. */
export const TELEGRAM_WAIT_S = 50;
/** An earlier version asks as often, and whether it answers a message or not, Telegram forgets it at the next time. So this machine is quicker. */
export const BESIDE_EARLIER_POLL_MS = 2_000;
/** While such a machine takes over, or a message waits that it may fetch. */
export const HURRIED_POLL_MS = 250;
/** A machine that has not asked for so long no longer knows that no other one does. */
const GAP_MS = 2 * TELEGRAM_POLL_MS;
/** Within this time a machine that has been asking all along has taken a message. */
const TAKEN_MS = 2 * GAP_MS;

/**
 * Telegram tells nobody who else asks, but a message that was taken is gone from it. So a machine that can't know lets
 * the first message wait: when it is still there after the others must have taken it, there is no other one.
 */
export class TelegramTurn {
  private isAlone = false;
  private askedAt = 0;
  private waiting: { readonly updateId: number; readonly since: number } | undefined;

  /** Another machine asks Telegram for the messages. */
  leave(): void {
    this.isAlone = false;
    this.waiting = undefined;
  }

  /** A request of this machine has waited at Telegram until now. Telegram ends it when another machine asks meanwhile. */
  hasWaited(until: number): void {
    if (this.isAlone) this.askedAt = until;
  }

  /**
   * After Telegram has answered what was asked at `askedAt`: whether this machine takes the messages, the first of which
   * is `updateId`. `place` is its place among the machines that can't be asked, undefined when there are none.
   */
  isMine(place: number | undefined, askedAt: number, updateId: number | undefined, now = Date.now()): boolean {
    if (place === undefined) this.isAlone = true;
    else if (askedAt - this.askedAt > GAP_MS) this.isAlone = false;
    this.askedAt = askedAt;
    if (!this.isAlone && updateId !== undefined) {
      if (this.waiting?.updateId !== updateId) this.waiting = { updateId, since: now };
      this.isAlone = now - this.waiting.since >= ((place ?? 0) + 1) * TAKEN_MS;
    }
    if (this.isAlone) this.waiting = undefined;
    return this.isAlone;
  }
}
