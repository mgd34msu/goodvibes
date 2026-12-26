/** The entry `goodvibes service install` writes for the system's service manager. */
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@goodvibes/driver-core';
import { writeFileAtomic } from '@goodvibes/sandbox';

export type ServiceManager = 'systemd' | 'launchd';

export const SYSTEMD_UNIT = 'goodvibes-daemon.service';

/** After a line of the entry: a service that still stores what it has is not ended by force. */
const WAITS_FOR_THE_END: Readonly<Record<ServiceManager, { readonly after: string; readonly line: string }>> = {
  systemd: { after: 'RestartSec=3', line: 'TimeoutStopSec=infinity' },
  // The manual of `launchd.plist` warns of waiting without an end, which can keep a Mac from shutting down for good.
  launchd: { after: '  <key>KeepAlive</key><true/>', line: '  <key>ExitTimeOut</key><integer>600</integer>' },
};

/** The part of an entry that says when the service is started again, and how long its end may take. */
export function lifeOfService(kind: ServiceManager): readonly string[] {
  const { after, line } = WAITS_FOR_THE_END[kind];
  return [after, line];
}

export function resolveServiceFilePath(kind: ServiceManager): string {
  return kind === 'launchd'
    ? join(homedir(), 'Library', 'LaunchAgents', 'dev.goodvibes.daemon.plist')
    : join(homedir(), '.config', 'systemd', 'user', SYSTEMD_UNIT);
}

/** Entries that GoodVibes 4.4.0 and earlier wrote do not say how long the end may take. */
export async function completeServiceEntry(): Promise<void> {
  const kind = process.platform === 'darwin' ? 'launchd' : 'systemd';
  const path = resolveServiceFilePath(kind);
  const { after, line } = WAITS_FOR_THE_END[kind];
  let text: string;
  try {
    // A link belongs to somebody who keeps the file elsewhere.
    if (!lstatSync(path).isFile()) return;
    text = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  const lines = text.split('\n');
  const at = lines.indexOf(after);
  if (at === -1 || /TimeoutStopSec|TimeoutSec|ExitTimeOut/.test(text)) return;
  lines.splice(at + 1, 0, line);
  writeFileAtomic(path, lines.join('\n'), { mode: 0o600, ensurePrivateParent: false });
  // launchd reads it at the next login.
  if (kind === 'launchd') return;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await runCommand(['systemctl', '--user', 'daemon-reload'], { env });
}
