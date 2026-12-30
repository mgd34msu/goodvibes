/**
 * What time it is for the assistant. It goes by the clock of the computer it works on, as the user sees it there, unless
 * that clock is wrong and those of the user's other machines are right.
 */
import { groupTimeOf, moveOf } from '@goodvibes/kernel';
import type { StoreClock } from '@goodvibes/mod-assistant';
import type { DaemonContext } from './daemon-context.ts';

export interface AssistantClock extends StoreClock {
  now(): number;
  /** A time that the clock of this computer has given, such as that of a message, and the other way round. */
  fromOwn(at: number): number;
  toOwn(at: number): number;
}

export function assistantClock({ sink, live }: Pick<DaemonContext, 'sink' | 'live'>): AssistantClock {
  const time = groupTimeOf(sink.db);
  /** By how much it is ahead of the time that all machines go by. */
  const ahead = (): number => live.clusterService?.clocks.ahead() ?? time.ahead();
  return {
    now: () => time.now() + ahead(),
    stamp: () => time.stamp(),
    toCommon: (at) => at - ahead(),
    toHere: (at) => at + ahead(),
    fromOwn: (at) => time.fromHere(at) + ahead(),
    toOwn: (at) => time.toHere(at - ahead()),
    hold: (take) => void time.hold('assistant', (change) => take((origin, at) => moveOf(change, origin, at))),
  };
}
