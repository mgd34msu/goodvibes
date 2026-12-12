import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WatcherRegistry, type WatcherChange } from './index.ts';

describe('Milestone H: mod-watchers native fs.watch, glob/directory watching, own-write suppression & pause/resume', () => {
  test('watches directories and globs while excluding node_modules/.git and suppressing own tool writes', () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-watch-ws-'));
    try {
      mkdirSync(join(ws, 'src'), { recursive: true });
      mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
      const tsFile = join(ws, 'src', 'app.ts');
      const mdFile = join(ws, 'src', 'readme.md');
      const nmFile = join(ws, 'node_modules', 'pkg', 'index.ts');
      writeFileSync(tsFile, 'export const v = 1;\n');
      writeFileSync(mdFile, '# docs\n');
      writeFileSync(nmFile, 'export const nm = 1;\n');

      const reg = new WatcherRegistry(db, { enableLiveWatch: true });
      const w = reg.register({
        workspaceRoot: ws,
        path: '.',
        kind: 'glob',
        globPattern: '**/*.ts',
        recursive: true,
        debounceMs: 0,
      });

      expect(w.kind).toBe('glob');
      expect(w.state).toBe('running');
      expect(reg.activeHandleCount()).toBeGreaterThanOrEqual(2);

      // Own tool write to src/app.ts -> suppressed!
      writeFileSync(tsFile, 'export const v = 2;\n');
      reg.noteOwnWrite(tsFile);
      const afterOwn = reg.poll();
      expect(afterOwn.length).toBe(0);

      // External write to ignored .md and node_modules/*.ts -> ignored!
      writeFileSync(mdFile, '# updated docs\n');
      writeFileSync(nmFile, 'export const nm = 2;\n');
      expect(reg.poll().length).toBe(0);

      // External write to src/app.ts -> detected as modified!
      writeFileSync(tsFile, 'export const v = 3;\n');
      const changes = reg.poll();
      expect(changes.length).toBe(1);
      expect(changes[0]!.path).toBe('src/app.ts');
      expect(changes[0]!.eventKind).toBe('modified');

      // Creating a new matched .ts file -> detected as created!
      writeFileSync(join(ws, 'src', 'new.ts'), 'export const created = true;\n');
      const created = reg.poll();
      expect(created.length).toBe(1);
      expect(created[0]!.path).toBe('src/new.ts');
      expect(created[0]!.eventKind).toBe('created');

      // Pause releases OS handles and skips polling; resume re-attaches
      const paused = reg.pause(w.id)!;
      expect(paused.state).toBe('paused');
      expect(reg.activeHandleCount()).toBe(0);
      writeFileSync(tsFile, 'export const v = 4;\n');
      expect(reg.poll().length).toBe(0);

      const resumed = reg.resume(w.id)!;
      expect(resumed.state).toBe('running');
      expect(reg.activeHandleCount()).toBeGreaterThanOrEqual(2);
      expect(reg.poll().length).toBe(1);

      reg.clear();
      expect(reg.activeHandleCount()).toBe(0);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('delivers live fs.watch onChanges, re-attaches after atomic renameSync, and suppresses own writes across overlapping watchers', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-watch-live-'));
    try {
      const target = join(ws, 'config.json');
      const tmpTarget = join(ws, 'config.json.tmp');
      writeFileSync(target, '{"v":1}\n');

      let resolveEvent!: (c: WatcherChange) => void;
      let nextEvent = new Promise<WatcherChange>((r) => { resolveEvent = r; });

      const reg = new WatcherRegistry(db, {
        enableLiveWatch: true,
        onChanges: (changes) => {
          for (const ch of changes) resolveEvent(ch);
        },
      });
      // Register BOTH a file watcher and a glob watcher covering the same file
      reg.register({ workspaceRoot: ws, path: 'config.json', kind: 'file', debounceMs: 0 });
      reg.register({ workspaceRoot: ws, path: '.', kind: 'glob', globPattern: '*.json', debounceMs: 0 });

      // Own tool write must be suppressed across BOTH overlapping watchers
      writeFileSync(target, '{"v":2}\n');
      reg.noteOwnWrite(target);
      expect(reg.poll()).toHaveLength(0);

      // Atomic rename replacement (new inode) triggers live fs.watch onChanges without polling!
      writeFileSync(tmpTarget, '{"v":3}\n');
      renameSync(tmpTarget, target);
      const ch1 = await nextEvent;
      expect(ch1.path).toBe('config.json');
      expect(ch1.eventKind).toBe('modified');

      // Second external write after atomic rename proves the watcher re-attached to the new inode!
      nextEvent = new Promise<WatcherChange>((r) => { resolveEvent = r; });
      writeFileSync(target, '{"v":4}\n');
      const ch2 = await nextEvent;
      expect(ch2.path).toBe('config.json');
      expect(ch2.currentHash).not.toBe(ch1.currentHash);

      reg.clear();
      expect(reg.activeHandleCount()).toBe(0);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('rejects symlink escapes outside workspace root fail-closed', () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-watch-esc-'));
    const outside = mkdtempSync(join(tmpdir(), 'gv-watch-out-'));
    try {
      const secret = join(outside, 'secret.txt');
      writeFileSync(secret, 'outside-secret');
      symlinkSync(secret, join(ws, 'escape.txt'));

      const reg = new WatcherRegistry(db, { enableLiveWatch: true });
      expect(() => reg.register({ workspaceRoot: ws, path: 'escape.txt' })).toThrow();
      expect(() => reg.register({ workspaceRoot: ws, path: '../outside.txt' })).toThrow();
      reg.clear();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
      db.close();
    }
  });
});
