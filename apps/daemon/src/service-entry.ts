/** The entry `goodvibes service install` writes for the system's service manager. */
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { freeEndedUnit, runCommand } from '@goodvibes/driver-core';
import { writeFileAtomic } from '@goodvibes/sandbox';

export type ServiceManager = 'systemd' | 'launchd';

export const SYSTEMD_UNIT = 'goodvibes-daemon.service';
export const LAUNCHD_LABEL = 'dev.goodvibes.daemon';

interface LifeLine {
  /** In an entry where something about it is said already, that stays as it is. */
  readonly isSet: RegExp;
  readonly line: string;
  /** Not for 4.4.0 and earlier, which leave it to systemd to tell programs that they are to end. */
  readonly endsItsPrograms?: true;
}

interface Life {
  /** The line that says when the service is started again. */
  readonly restart: string;
  readonly rest: readonly LifeLine[];
}

const LIFE: Readonly<Record<ServiceManager, Life>> = {
  systemd: {
    restart: 'RestartSec=3',
    rest: [
      // A service that still stores what it has is not ended by force.
      { isSet: /^\s*Timeout(?:Stop)?Sec\s*=/m, line: 'TimeoutStopSec=infinity' },
      // It ends what it has started itself. What doesn't let itself be ended is killed once the service has ended.
      { isSet: /^\s*KillMode\s*=/m, line: 'KillMode=mixed', endsItsPrograms: true },
    ],
  },
  launchd: {
    restart: '  <key>KeepAlive</key><true/>',
    rest: [
      // The same as `TimeoutStopSec`. The manual of `launchd.plist` warns of waiting without an end, which can keep a Mac from shutting down for good.
      { isSet: /ExitTimeOut/, line: '  <key>ExitTimeOut</key><integer>600</integer>' },
      // Otherwise macOS slows down the service, and with it everything the agent runs.
      { isSet: /ProcessType/, line: '  <key>ProcessType</key><string>Interactive</string>' },
    ],
  },
};

/** The part of an entry that says how the service is kept running, and how it ends. */
export function lifeOfService(kind: ServiceManager): readonly string[] {
  const { restart, rest } = LIFE[kind];
  return [restart, ...rest.map(({ line }) => line)];
}

export function resolveServiceFilePath(kind: ServiceManager): string {
  return kind === 'launchd'
    ? join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)
    : join(homedir(), '.config', 'systemd', 'user', SYSTEMD_UNIT);
}

/**
 * Entries that GoodVibes 4.4.0 and earlier wrote, and those written by hand, lack some of it. While the version before
 * still runs, only what is right for its end, too, is added.
 */
export async function completeServiceEntry(running: 'this version' | 'version before'): Promise<void> {
  const kind = process.platform === 'darwin' ? 'launchd' : 'systemd';
  const path = resolveServiceFilePath(kind);
  const { restart, rest } = LIFE[kind];
  let text: string;
  try {
    // A link belongs to somebody who keeps the file elsewhere.
    if (!lstatSync(path).isFile()) return;
    text = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  const lines = text.split('\n');
  const missing = rest
    .filter(({ isSet, endsItsPrograms }) => !isSet.test(text) && (running === 'this version' || !endsItsPrograms))
    .map(({ line }) => line);
  // Written by hand, an entry of systemd may lack that line, but not the heading of this part.
  const at = lines.includes(restart) ? lines.indexOf(restart) : lines.findIndex((line) => line.trim() === '[Service]');
  if (at === -1 || missing.length === 0) return;
  lines.splice(at + 1, 0, ...missing);
  writeFileAtomic(path, lines.join('\n'), { mode: 0o600, ensurePrivateParent: false });
  // launchd reads it at the next login.
  if (kind === 'launchd') return;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await runCommand(['systemctl', '--user', 'daemon-reload'], { env });
}

/**
 * For whoever waits until systemd starts the service again: when it has ended by a crash, or is a version that doesn't end
 * its programs itself, one of them would hold that up for as long as it wants. Says which one hangs in the system.
 */
export async function freeEndedService(say: (line: string) => void): Promise<void> {
  for (const program of await freeEndedUnit(SYSTEMD_UNIT).catch(() => [])) {
    say(`${program} hangs in the system, as with a network folder that does not answer, and can't be ended before that goes on. GoodVibes does not wait for it any longer.`);
  }
}
