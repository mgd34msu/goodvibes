/** A program keeps the time zone it began in, also when the computer is taken to another one. This lets it follow. */
import { readFileSync, readlinkSync } from 'node:fs';
import { isTimeZone, unrefTimer } from '@goodvibes/contracts';

const LOOK_EVERY_MS = 30_000;

/** The time zone the system is set to now, where it says so by name. */
function systemZone(): string | undefined {
  const places = [
    () => readlinkSync('/etc/localtime').split('/zoneinfo/')[1],
    () => readFileSync('/etc/timezone', 'utf8').trim(),
  ];
  for (const read of places) {
    try {
      const zone = read();
      if (zone && isTimeZone(zone)) return zone;
    } catch { /* It is not said there. */ }
  }
  return undefined;
}

/** Goes by the computer's time zone from now on, and tells of each change. One that is named in `TZ` stays. */
export function followComputerZone(changed?: () => void): () => void {
  if (process.env['TZ']) return () => {};
  let known = systemZone();
  const timer = setInterval(() => {
    const zone = systemZone();
    if (zone === undefined || zone === known) return;
    known = zone;
    // Only this program takes it: what it starts isn't told of it, and asks the system itself.
    process.env['TZ'] = zone;
    changed?.();
  }, LOOK_EVERY_MS);
  unrefTimer(timer);
  return () => clearInterval(timer);
}
