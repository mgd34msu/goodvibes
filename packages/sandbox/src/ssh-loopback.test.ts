import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderBehind } from './ssh-loopback.ts';

test('an address over SSH that leads back to this computer with the own account is the folder there', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'gv-ssh-here-'));
  try {
    const own = String(process.getuid?.());
    const behind = (host: string, isByOther = false, uid = own): Promise<string | undefined> =>
      folderBehind(folder, { host, port: '22', isByOther, user: 'person', known: { names: [host], files: [], tokens: {} } }, async ([program]) => (program === 'id' ? `${uid}\n` : ''));

    expect(await behind('127.0.0.1')).toBe(folder);
    expect(await behind('::1')).toBe(folder);
    expect(await behind('203.0.113.9')).toBeUndefined();
    // Through another computer, that address is one of its own.
    expect(await behind('127.0.0.1', true)).toBeUndefined();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
