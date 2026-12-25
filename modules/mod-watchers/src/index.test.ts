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
});
