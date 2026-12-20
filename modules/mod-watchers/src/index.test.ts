import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WatcherRegistry } from './index.ts';

describe('mod-watchers', () => {
  test('detects content hash changes inside workspace and refuses escaping paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-watch-'));
    try {
      const file = join(dir, 'config.json');
      writeFileSync(file, '{"v":1}', 'utf8');
      const reg = new WatcherRegistry();
      expect(() => reg.register({ workspaceRoot: dir, path: '../../etc/passwd' })).toThrow(/escapes workspace/);
      const w = reg.register({ workspaceRoot: dir, path: 'config.json' });
      expect(reg.poll().length).toBe(0);
      writeFileSync(file, '{"v":2}', 'utf8');
      const changes = reg.poll();
      expect(changes.length).toBe(1);
      expect(changes[0]?.watcherId).toBe(w.id);
      expect(reg.poll().length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('redacts custom getExtraSecrets values from watcher labels and persisted errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-watch-secret-'));
    const db = new Database(':memory:');
    const customSecret = 'corp_opaque_watch_secret_9876543210';
    try {
      const file = join(dir, 'app.conf');
      writeFileSync(file, 'ok', 'utf8');
      const reg = new WatcherRegistry(db, {
        enableLiveWatch: false,
        getExtraSecrets: () => [customSecret],
      });
      const rec = reg.register({
        workspaceRoot: dir,
        path: 'app.conf',
        label: `Config ${customSecret}`,
      });
      expect(rec.label).not.toContain(customSecret);
      expect(rec.label).toContain('[REDACTED]');

      // Seed a raw error row containing the custom secret and ensure loadFromDb redacts it
      db.query('UPDATE mod_watchers SET last_error = ? WHERE id = ?').run(`Crash ${customSecret}`, rec.id);
      const reg2 = new WatcherRegistry(db, {
        enableLiveWatch: false,
        getExtraSecrets: () => [customSecret],
      });
      const loaded = reg2.get(rec.id);
      expect(loaded?.label).not.toContain(customSecret);
      expect(loaded?.lastError).not.toContain(customSecret);
      expect(loaded?.lastError).toContain('[REDACTED]');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
