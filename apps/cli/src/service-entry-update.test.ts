import { describe, expect, test } from 'bun:test';
import { renewedEntry } from './service-entry-update.ts';
import { generateServiceConfig } from './subcommands.ts';

const PROGRAM = '/new/place/goodvibes-daemon';
const fresh = (kind: 'systemd' | 'launchd', home?: string) => ({ text: generateServiceConfig(kind, PROGRAM, home), program: PROGRAM, hasDataDir: home !== undefined });

describe('installing the service over an entry somebody has changed', () => {
  test('systemd: only the program and the data folder change', () => {
    const written = [
      '[Unit]', 'After=network.target mnt-data.mount', '',
      '[Service]', 'Environment=MY_KEY=abc "OTHER=a b"', 'Environment=GOODVIBES_HOME=/old/data', 'MemoryMax=4G', '# a note', 'TimeoutStopSec=90', 'ExecStart=/old/place/goodvibes daemon', '',
      '[Install]', 'WantedBy=default.target', '',
    ].join('\n');
    const kept = renewedEntry('systemd', written, fresh('systemd'))!;
    for (const line of ['After=network.target mnt-data.mount', 'Environment=MY_KEY=abc "OTHER=a b"', 'Environment=GOODVIBES_HOME=/old/data', 'MemoryMax=4G', '# a note', 'TimeoutStopSec=90']) {
      expect(kept.text.split('\n')).toContain(line);
    }
    expect(kept.text.match(/^ExecStart=.*$/gm)).toEqual([`ExecStart=${PROGRAM}`]);
    expect(kept.text.match(/^TimeoutStopSec=.*$/gm)).toEqual(['TimeoutStopSec=90']);
    // The value of a variable may be a key, so it isn't shown.
    expect(kept.own).toEqual(['After=network.target mnt-data.mount', 'Environment=MY_KEY OTHER', 'MemoryMax=4G', 'TimeoutStopSec=90']);

    const moved = renewedEntry('systemd', written, fresh('systemd', '/new/data'))!;
    expect(moved.text.match(/^.*GOODVIBES_HOME.*$/gm)).toEqual(['Environment=GOODVIBES_HOME=/new/data']);
    expect(renewedEntry('systemd', moved.text, fresh('systemd', '/new/data'))!.text).toBe(moved.text);
  });

  test('systemd: a command of their own stays', () => {
    const written = '[Service]\nExecStart=/usr/bin/nice /old/place/goodvibes-daemon\n';
    const { text, own } = renewedEntry('systemd', written, fresh('systemd'))!;
    expect(text).toContain('ExecStart=/usr/bin/nice /old/place/goodvibes-daemon');
    expect(own).toEqual(['ExecStart=/usr/bin/nice /old/place/goodvibes-daemon']);
  });

  test('launchd: only the program and the data folder change', () => {
    const written = generateServiceConfig('launchd', '/old/place/goodvibes-daemon', '/old/data')
      .replace('<key>RunAtLoad</key>', '<key>Nice</key><integer>5</integer>\n  <key>RunAtLoad</key>')
      .replace('<key>GOODVIBES_SUPERVISED</key>', '<key>MY_KEY</key>\n    <string>abc</string>\n    <key>GOODVIBES_SUPERVISED</key>');
    const { text, own } = renewedEntry('launchd', written, fresh('launchd', '/new/data'))!;
    expect(text).toBe(written.replace('/old/place/goodvibes-daemon', PROGRAM).replace('/old/data', '/new/data'));
    expect(own).toEqual(['MY_KEY', 'Nice']);
  });
});
