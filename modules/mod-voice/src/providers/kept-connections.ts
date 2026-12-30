/**
 * A connection to a speech service stays open for the next sentence, so that none waits for a new one. After a change of
 * the network, or when the computer has slept, nothing answers on the old ones any more, and they don't show it.
 */
import { networkInterfaces } from 'node:os';

/** So long a connection that nobody uses is kept at most, here and in Bun. */
export const KEPT_FOR_MS = 5 * 60_000;
/** The clocks of a computer that has slept are apart by the time it did. */
const SLEPT_MS = 5_000;

const networkNow = (): { readonly addresses: string; readonly slept: number } => ({
  addresses: Object.values(networkInterfaces()).flatMap((all) => all?.map(({ address }) => address) ?? []).sort().join(' '),
  slept: Date.now() - performance.now(),
});

let known = networkNow();
let changedAt = -Infinity;

/** Whether what is open since `openedAt`, by `performance.now()`, still leads somewhere. */
export function isSameNetwork(openedAt: number): boolean {
  const now = networkNow();
  if (now.addresses !== known.addresses || Math.abs(now.slept - known.slept) > SLEPT_MS) changedAt = performance.now();
  known = now;
  return openedAt > changedAt;
}

/** Whether a request may take a connection that is open already. After a change all of them are new until no old one is left. */
export const mayKeepConnection = (): boolean => isSameNetwork(performance.now() - KEPT_FOR_MS - 60_000);
