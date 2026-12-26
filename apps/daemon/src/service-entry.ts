/** The entry `goodvibes service install` writes for the system's service manager. */
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@goodvibes/driver-core';
import { writeFileAtomic } from '@goodvibes/sandbox';

export type ServiceManager = 'systemd' | 'launchd';

export const SYSTEMD_UNIT = 'goodvibes-daemon.service';
export const LAUNCHD_LABEL = 'dev.goodvibes.daemon';

interface Life {
  /** The line that says when the service is started again. */
  readonly restart: string;
  readonly rest: readonly { readonly isSet: RegExp; readonly line: string }[];
}

const LIFE: Readonly<Record<ServiceManager, Life>> = {
  systemd: {
    restart: 'RestartSec=3',
    // A service that still stores what it has is not ended by force.
    rest: [{ isSet: /TimeoutStopSec|TimeoutSec/, line: 'TimeoutStopSec=infinity' }],
  },
  launchd: {
    restart: '  <key>KeepAlive</key><true/>',
    rest: [
      // The same. The manual of `launchd.plist` warns of waiting without an end, which can keep a Mac from shutting down for good.
      { isSet: /ExitTimeOut/, line: '  <key>ExitTimeOut</key><integer>600</integer>' },
      // Otherwise macOS slows down the service, and with it everything the agent runs.
      { isSet: /ProcessType/, line: '  <key>ProcessType</key><string>Interactive</string>' },
    ],
  },
};

/** The part of an entry that says how the service is kept running, and how long its end may take. */
export function lifeOfService(kind: ServiceManager): readonly string[] {
  const { restart, rest } = LIFE[kind];
  return [restart, ...rest.map(({ line }) => line)];
}

export function resolveServiceFilePath(kind: ServiceManager): string {
  return kind === 'launchd'
    ? join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)
    : join(homedir(), '.config', 'systemd', 'user', SYSTEMD_UNIT);
}

/** Entries that GoodVibes 4.4.0 and earlier wrote lack some of it. */
export async function completeServiceEntry(): Promise<void> {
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
  const at = lines.indexOf(restart);
  const missing = rest.filter(({ isSet }) => !isSet.test(text)).map(({ line }) => line);
  if (at === -1 || missing.length === 0) return;
  lines.splice(at + 1, 0, ...missing);
  writeFileAtomic(path, lines.join('\n'), { mode: 0o600, ensurePrivateParent: false });
  // launchd reads it at the next login.
  if (kind === 'launchd') return;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await runCommand(['systemctl', '--user', 'daemon-reload'], { env });
}
