import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, type FSWatcher } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWatchersModule,
  probeRegularFileSafe,
  probeRegularFileSafeAsync,
  WatcherRegistry,
  type ProbeRegularFileFsOps,
  type WatcherChange,
  type WatcherChangeEvent,
} from './index.ts';

describe('mod-watchers native fs.watch, glob/directory watching, own-write suppression & pause/resume', () => {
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

  test('bounds directory walk file hashing without false deletions, refuses symlink swaps, and auto-recovers degraded watchers on poll', () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-watch-reg-'));
    try {
      // 1. maxWalkFiles caps synchronous hashing per poll and avoids false deletions on truncated walks
      mkdirSync(join(ws, 'many'), { recursive: true });
      for (let i = 0; i < 6; i += 1) {
        writeFileSync(join(ws, 'many', `f${i}.ts`), `export const n = ${i};\n`);
      }
      const regCap = new WatcherRegistry(db, { enableLiveWatch: false, maxWalkFiles: 2 });
      const wCap = regCap.register({
        workspaceRoot: ws,
        path: 'many',
        kind: 'glob',
        globPattern: '**/*.ts',
        recursive: true,
        debounceMs: 0,
      });
      // Subsequent poll with no changes must not emit spurious 'deleted' events for files beyond cap
      expect(regCap.poll()).toHaveLength(0);
      regCap.remove(wCap.id);
      regCap.clear();

      // 2. Symlink inside watched directory is skipped safely (O_NOFOLLOW / lstat guard)
      const outsideTarget = join(ws, 'real-target.txt');
      writeFileSync(outsideTarget, 'real-data');
      mkdirSync(join(ws, 'symdir'), { recursive: true });
      symlinkSync(outsideTarget, join(ws, 'symdir', 'link.txt'));
      writeFileSync(join(ws, 'symdir', 'regular.txt'), 'v1');
      const regSym = new WatcherRegistry(db, { enableLiveWatch: false });
      const wSym = regSym.register({ workspaceRoot: ws, path: 'symdir', kind: 'directory', debounceMs: 0 });
      writeFileSync(outsideTarget, 'mutated-via-target');
      expect(regSym.poll()).toHaveLength(0);
      writeFileSync(join(ws, 'symdir', 'regular.txt'), 'v2');
      const regChanges = regSym.poll();
      expect(regChanges).toHaveLength(1);
      expect(regChanges[0]!.path).toBe('symdir/regular.txt');
      regSym.remove(wSym.id);
      regSym.clear();

      // 3. Degraded watcher auto-recovers live fs.watch handles on poll() when missing directory reappears
      const regRecover = new WatcherRegistry(db, { enableLiveWatch: true });
      const missingSub = join(ws, 'later-dir');
      const wDeg = regRecover.register({
        workspaceRoot: ws,
        path: 'later-dir',
        kind: 'directory',
        debounceMs: 0,
      });
      expect(wDeg.state).toBe('degraded');
      expect(regRecover.activeHandleCount()).toBe(0);

      // Re-create the watched directory -> poll() recovers live watch handle and clears 'degraded'
      mkdirSync(missingSub, { recursive: true });
      writeFileSync(join(missingSub, 'hello.ts'), 'export const hi = 1;\n');
      const recoveredChanges = regRecover.poll();
      expect(recoveredChanges.some((c) => c.path === 'later-dir/hello.ts' && c.eventKind === 'created')).toBe(true);
      const after = regRecover.get(wDeg.id)!;
      expect(after.state).toBe('running');
      expect(after.lastError).toBeUndefined();
      expect(regRecover.activeHandleCount()).toBeGreaterThanOrEqual(1);
      regRecover.clear();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('Round-2 audit regression: cap-degraded watcher preserves live fs.watch handles and pending debounce timers across poll() ticks and tops up in-place when capacity frees', () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-watch-r2-'));
    try {
      mkdirSync(join(ws, 'holder'), { recursive: true });
      mkdirSync(join(ws, 'capped', 'sub1'), { recursive: true });
      mkdirSync(join(ws, 'capped', 'sub2'), { recursive: true });
      writeFileSync(join(ws, 'capped', 'a.ts'), 'export const a = 1;\n');

      // Cap at 3 kernel watches total: holder uses 1, capped uses 2 (root + sub1) and degrades on sub2
      const reg = new WatcherRegistry(db, { enableLiveWatch: true, maxWatchedPaths: 3 });
      const wHolder = reg.register({
        workspaceRoot: ws,
        path: 'holder',
        kind: 'directory',
        recursive: false,
        debounceMs: 60_000,
      });
      const wCapped = reg.register({
        workspaceRoot: ws,
        path: 'capped',
        kind: 'directory',
        recursive: true,
        debounceMs: 60_000,
      });

      expect(wHolder.state).toBe('running');
      expect(wCapped.state).toBe('degraded');
      expect(reg.activeHandleCount()).toBe(3);

      // Inspect internal liveHandles + debounceTimers via typed structural view (zero any)
      interface WatcherInternals {
        readonly liveHandles: Map<string, Map<string, unknown>>;
        readonly debounceTimers: Map<string, ReturnType<typeof setTimeout>>;
        schedulePathCheck(watcherId: string, fullPath: string): void;
      }
      const internals = reg as unknown as WatcherInternals;
      const beforeHandles = new Map(internals.liveHandles.get(wCapped.id)!);
      expect(beforeHandles.size).toBe(2);

      // Queue a pending debounce timer (long debounce so it remains pending without sleeping)
      const pendingFile = join(ws, 'capped', 'a.ts');
      internals.schedulePathCheck(wCapped.id, pendingFile);
      const debounceKey = `${wCapped.id}::${pendingFile}`;
      const pendingTimerBefore = internals.debounceTimers.get(debounceKey);
      expect(pendingTimerBefore).toBeDefined();

      // Poll multiple times while cap is still saturated -> handles & pending debounce MUST NOT be torn down
      reg.poll();
      reg.poll();
      expect(reg.get(wCapped.id)?.state).toBe('degraded');
      expect(reg.activeHandleCount()).toBe(3);
      const afterHandles = internals.liveHandles.get(wCapped.id)!;
      expect(afterHandles.size).toBe(2);
      for (const [dirPath, handleRef] of beforeHandles.entries()) {
        expect(afterHandles.get(dirPath)).toBe(handleRef);
      }
      expect(internals.debounceTimers.get(debounceKey)).toBe(pendingTimerBefore);

      // Remove holder watcher to free 1 watch slot -> poll() tops up sub2 in-place without closing existing handles or dropping debounce
      expect(reg.remove(wHolder.id)).toBe(true);
      expect(reg.activeHandleCount()).toBe(2);
      reg.poll();
      expect(reg.get(wCapped.id)?.state).toBe('running');
      expect(reg.get(wCapped.id)?.lastError).toBeUndefined();
      expect(reg.activeHandleCount()).toBe(3);
      const toppedUp = internals.liveHandles.get(wCapped.id)!;
      expect(toppedUp.size).toBe(3);
      for (const [dirPath, handleRef] of beforeHandles.entries()) {
        expect(toppedUp.get(dirPath)).toBe(handleRef);
      }
      expect(internals.debounceTimers.get(debounceKey)).toBe(pendingTimerBefore);

      reg.clear();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('Round-6 audit regression: cap-degraded watcher recovers to running when either a watched subdir or the unwatched subdir is deleted at cap', () => {
    interface WatcherInternals {
      readonly liveHandles: Map<string, Map<string, unknown>>;
      readonly debounceTimers: Map<string, ReturnType<typeof setTimeout>>;
      schedulePathCheck(watcherId: string, fullPath: string): void;
    }

    // Case 1: deleting a WATCHED subdir frees a slot before the cap check and attaches the previously unwatched subdir
    const db1 = new Database(':memory:');
    const ws1 = realpathSync(mkdtempSync(join(tmpdir(), 'gv-watch-r6-watched-')));
    try {
      const root1 = join(ws1, 'capped');
      const sub1 = join(root1, 'sub1');
      const sub2 = join(root1, 'sub2');
      mkdirSync(sub1, { recursive: true });
      mkdirSync(sub2, { recursive: true });
      writeFileSync(join(root1, 'keep.ts'), 'export const k = 1;\n');

      const reg1 = new WatcherRegistry(db1, { enableLiveWatch: true, maxWatchedPaths: 2 });
      const w1 = reg1.register({
        workspaceRoot: ws1,
        path: 'capped',
        kind: 'directory',
        recursive: true,
        debounceMs: 60_000,
      });
      expect(w1.state).toBe('degraded');
      expect(reg1.activeHandleCount()).toBe(2);

      const internals1 = reg1 as unknown as WatcherInternals;
      const handles1 = internals1.liveHandles.get(w1.id)!;
      const watchedSub = handles1.has(sub1) ? sub1 : sub2;
      const unwatchedSub = watchedSub === sub1 ? sub2 : sub1;
      expect(handles1.has(root1)).toBe(true);
      expect(handles1.has(watchedSub)).toBe(true);
      expect(handles1.has(unwatchedSub)).toBe(false);

      const rootHandleBefore = handles1.get(root1);
      const pendingFile1 = join(root1, 'keep.ts');
      internals1.schedulePathCheck(w1.id, pendingFile1);
      const timerBefore1 = internals1.debounceTimers.get(`${w1.id}::${pendingFile1}`);
      expect(timerBefore1).toBeDefined();

      // Delete the watched subdir and immediately poll while at cap=2
      rmSync(watchedSub, { recursive: true, force: true });
      reg1.poll();

      expect(reg1.get(w1.id)?.state).toBe('running');
      expect(reg1.get(w1.id)?.lastError).toBeUndefined();
      expect(reg1.activeHandleCount()).toBe(2);
      expect(handles1.has(watchedSub)).toBe(false);
      expect(handles1.has(unwatchedSub)).toBe(true);
      expect(handles1.get(root1)).toBe(rootHandleBefore);
      expect(internals1.debounceTimers.get(`${w1.id}::${pendingFile1}`)).toBe(timerBefore1);

      reg1.clear();
    } finally {
      rmSync(ws1, { recursive: true, force: true });
      db1.close();
    }

    // Case 2: deleting the UNWATCHED subdir leaves zero unwatched dirs -> clears 'degraded' to 'running' at cap=2
    const db2 = new Database(':memory:');
    const ws2 = realpathSync(mkdtempSync(join(tmpdir(), 'gv-watch-r6-unwatched-')));
    try {
      const root2 = join(ws2, 'capped');
      const sub1 = join(root2, 'sub1');
      const sub2 = join(root2, 'sub2');
      mkdirSync(sub1, { recursive: true });
      mkdirSync(sub2, { recursive: true });
      writeFileSync(join(root2, 'keep.ts'), 'export const k = 2;\n');

      const reg2 = new WatcherRegistry(db2, { enableLiveWatch: true, maxWatchedPaths: 2 });
      const w2 = reg2.register({
        workspaceRoot: ws2,
        path: 'capped',
        kind: 'directory',
        recursive: true,
        debounceMs: 60_000,
      });
      expect(w2.state).toBe('degraded');
      expect(reg2.activeHandleCount()).toBe(2);

      const internals2 = reg2 as unknown as WatcherInternals;
      const handles2 = internals2.liveHandles.get(w2.id)!;
      const watchedSub = handles2.has(sub1) ? sub1 : sub2;
      const unwatchedSub = watchedSub === sub1 ? sub2 : sub1;
      const rootHandleBefore = handles2.get(root2);
      const subHandleBefore = handles2.get(watchedSub);
      const pendingFile2 = join(root2, 'keep.ts');
      internals2.schedulePathCheck(w2.id, pendingFile2);
      const timerBefore2 = internals2.debounceTimers.get(`${w2.id}::${pendingFile2}`);
      expect(timerBefore2).toBeDefined();

      // Delete the unwatched subdir and immediately poll while still at cap=2
      rmSync(unwatchedSub, { recursive: true, force: true });
      reg2.poll();

      expect(reg2.get(w2.id)?.state).toBe('running');
      expect(reg2.get(w2.id)?.lastError).toBeUndefined();
      expect(reg2.activeHandleCount()).toBe(2);
      expect(handles2.get(root2)).toBe(rootHandleBefore);
      expect(handles2.get(watchedSub)).toBe(subHandleBefore);
      expect(internals2.debounceTimers.get(`${w2.id}::${pendingFile2}`)).toBe(timerBefore2);

      reg2.clear();
    } finally {
      rmSync(ws2, { recursive: true, force: true });
      db2.close();
    }
  });

  test('Round-8 audit regressions: post-registration symlink creation and regular-file-to-symlink swaps stay on parent fallback and never attach kernel watches outside workspace', async () => {
    interface WatcherInternals {
      readonly liveHandles: Map<string, Map<string, unknown>>;
    }

    const db = new Database(':memory:');
    const wsRaw = mkdtempSync(join(tmpdir(), 'gv-watch-r8-ws-'));
    const outside = mkdtempSync(join(tmpdir(), 'gv-watch-r8-out-'));
    const registries: WatcherRegistry[] = [];
    try {
      const ws = realpathSync(wsRaw);
      const secret1 = join(outside, 'secret1.txt');
      const secret2 = join(outside, 'secret2.txt');
      writeFileSync(secret1, 'outside-secret-1\n');
      writeFileSync(secret2, 'outside-secret-2\n');

      // Case 1: Non-existent file -> replaced by symlink -> later replaced by real regular file
      const events1: WatcherChange[] = [];
      let resolve1: ((c: WatcherChange) => void) | null = null;
      let nextChange1 = new Promise<WatcherChange>((r) => { resolve1 = r; });

      const reg1 = new WatcherRegistry(db, {
        enableLiveWatch: true,
        onChanges: (changes) => {
          for (const ch of changes) {
            events1.push(ch);
            if (resolve1) {
              const fn = resolve1;
              resolve1 = null;
              fn(ch);
            }
          }
        },
      });
      registries.push(reg1);
      const w1 = reg1.register({ workspaceRoot: ws, path: 'late.txt', kind: 'file', debounceMs: 0 });
      const internals1 = reg1 as unknown as WatcherInternals;
      const target1 = join(ws, 'late.txt');

      // Initially watching parent directory only
      expect(internals1.liveHandles.get(w1.id)?.has(ws)).toBe(true);
      expect(internals1.liveHandles.get(w1.id)?.has(target1)).toBe(false);

      // Create post-registration symlink pointing outside workspace
      symlinkSync(secret1, target1);
      // Mutate outside secret and poll: watcher must emit NOTHING and MUST keep parent fallback handle (never attach to target1)
      writeFileSync(secret1, 'outside-secret-1-mutated\n');
      expect(reg1.poll()).toHaveLength(0);
      expect(events1).toHaveLength(0);
      expect(internals1.liveHandles.get(w1.id)?.has(ws)).toBe(true);
      expect(internals1.liveHandles.get(w1.id)?.has(target1)).toBe(false);
      expect(internals1.liveHandles.get(w1.id)?.has(secret1)).toBe(false);

      // Remove symlink and create a genuine regular file -> parent fallback MUST still be alive and detect it!
      unlinkSync(target1);
      writeFileSync(target1, 'genuine-file-v1\n');
      const ch1 = await nextChange1;
      expect(ch1.path).toBe('late.txt');
      expect(ch1.eventKind).toBe('created');
      expect(internals1.liveHandles.get(w1.id)?.has(ws)).toBe(true);
      reg1.clear();

      // Case 2: Existing regular file -> atomically replaced by symlink -> later replaced by real regular file
      const livePath = join(ws, 'live.txt');
      writeFileSync(livePath, 'regular-v1\n');
      let resolve2: ((c: WatcherChange) => void) | null = null;
      let nextChange2 = new Promise<WatcherChange>((r) => { resolve2 = r; });

      const reg2 = new WatcherRegistry(db, {
        enableLiveWatch: true,
        onChanges: (changes) => {
          for (const ch of changes) {
            if (resolve2) {
              const fn = resolve2;
              resolve2 = null;
              fn(ch);
            }
          }
        },
      });
      registries.push(reg2);
      const w2 = reg2.register({ workspaceRoot: ws, path: 'live.txt', kind: 'file', debounceMs: 0 });
      const internals2 = reg2 as unknown as WatcherInternals;
      expect([...(internals2.liveHandles.get(w2.id)?.keys() ?? [])]).toEqual([ws]);

      // Atomically swap regular file with symlink to outside secret
      const tmpLink = join(ws, 'live.txt.linktmp');
      symlinkSync(secret2, tmpLink);
      renameSync(tmpLink, livePath);
      const deletedEv = await nextChange2;
      expect(deletedEv.path).toBe('live.txt');
      expect(deletedEv.eventKind).toBe('deleted');

      // Kernel watch handle MUST have dropped livePath and fallen back to ws parentDir (never attached to symlink target!)
      expect(internals2.liveHandles.get(w2.id)?.has(ws)).toBe(true);
      expect(internals2.liveHandles.get(w2.id)?.has(livePath)).toBe(false);
      expect(internals2.liveHandles.get(w2.id)?.has(secret2)).toBe(false);

      // Mutating outside target produces zero changes
      writeFileSync(secret2, 'outside-secret-2-mutated\n');
      expect(reg2.poll()).toHaveLength(0);

      // Replacing symlink with a regular file recovers live watching automatically!
      nextChange2 = new Promise<WatcherChange>((r) => { resolve2 = r; });
      const tmpReal = join(ws, 'live.txt.realtmp');
      writeFileSync(tmpReal, 'regular-v2\n');
      renameSync(tmpReal, livePath);
      const restoredEv = await nextChange2;
      expect(restoredEv.path).toBe('live.txt');
      expect(restoredEv.eventKind).toBe('created');

      // An editor saves by putting a new file in the place of the old one: every save is reported, not only the first
      for (const text of ['regular-v3\n', 'regular-v4\n']) {
        nextChange2 = new Promise<WatcherChange>((r) => { resolve2 = r; });
        writeFileSync(tmpReal, text);
        renameSync(tmpReal, livePath);
        expect((await nextChange2).eventKind).toBe('modified');
      }
      reg2.clear();

      // Case 3: Degraded file watcher recovery when missing parent appears containing a symlink -> stays on parent fallback
      const reg3 = new WatcherRegistry(db, { enableLiveWatch: true });
      registries.push(reg3);
      const w3 = reg3.register({ workspaceRoot: ws, path: 'missing-sub/doc.txt', kind: 'file', debounceMs: 0 });
      expect(w3.state).toBe('degraded');
      const subDir = join(ws, 'missing-sub');
      mkdirSync(subDir, { recursive: true });
      const symInsideSub = join(subDir, 'doc.txt');
      symlinkSync(join(ws, 'live.txt'), symInsideSub);
      reg3.poll();
      const internals3 = reg3 as unknown as WatcherInternals;
      expect(internals3.liveHandles.get(w3.id)?.has(symInsideSub)).toBe(false);
      expect(internals3.liveHandles.get(w3.id)?.has(subDir)).toBe(true);
      reg3.clear();
    } finally {
      for (const reg of registries) reg.clear();
      rmSync(wsRaw, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
      db.close();
    }
  });

  test('Closure Audit R2 regressions: own-tool deletion suppression on file watchers (poll + live fs.watch), dangling-symlink non-suppression, and in-workspace symlink registration', async () => {
    const db = new Database(':memory:');
    const rootTmp = mkdtempSync(join(tmpdir(), 'gv-watch-r2-close-'));
    const ws = join(rootTmp, 'workspace');
    const wsAlias = join(rootTmp, 'workspace-alias');
    mkdirSync(ws, { recursive: true });
    symlinkSync(ws, wsAlias);
    const registries: WatcherRegistry[] = [];
    try {
      // Case 1: Own-tool deletion suppression on kind === 'file' via poll() (including symlinked workspace alias in noteOwnWrite)
      const pollFile = join(ws, 'poll-del.txt');
      writeFileSync(pollFile, 'initial-poll-content\n');
      const regPoll = new WatcherRegistry(db, { enableLiveWatch: false });
      registries.push(regPoll);
      const wPoll = regPoll.register({ workspaceRoot: ws, path: 'poll-del.txt', kind: 'file', debounceMs: 0 });
      expect(wPoll.lastHash).not.toBeNull();

      unlinkSync(pollFile);
      regPoll.noteOwnWrite(join(wsAlias, 'poll-del.txt'));
      expect(regPoll.poll()).toHaveLength(0);
      expect(regPoll.get(wPoll.id)?.lastHash).toBeNull();

      // External recreation after suppressed own-delete MUST still fire 'created'
      writeFileSync(pollFile, 'recreated-poll-content\n');
      const recreatedPoll = regPoll.poll();
      expect(recreatedPoll).toHaveLength(1);
      expect(recreatedPoll[0]!.eventKind).toBe('created');
      regPoll.clear();

      // Case 2: Own-tool deletion suppression on kind === 'file' via live fs.watch
      const liveFile = join(ws, 'live-del.txt');
      writeFileSync(liveFile, 'initial-live-content\n');
      const liveEvents: WatcherChange[] = [];
      let resolveLive: ((c: WatcherChange) => void) | null = null;
      const nextLive = (): Promise<WatcherChange> => new Promise<WatcherChange>((r) => { resolveLive = r; });

      const regLive = new WatcherRegistry(db, {
        enableLiveWatch: true,
        onChanges: (changes) => {
          for (const ch of changes) {
            liveEvents.push(ch);
            if (resolveLive) {
              const fn = resolveLive;
              resolveLive = null;
              fn(ch);
            }
          }
        },
      });
      registries.push(regLive);
      const wLive = regLive.register({ workspaceRoot: ws, path: 'live-del.txt', kind: 'file', debounceMs: 0 });
      expect(wLive.lastHash).not.toBeNull();

      unlinkSync(liveFile);
      regLive.noteOwnWrite(join(wsAlias, 'live-del.txt'));

      // Yield to I/O loop until live fs.watch processes the deletion and silently clears lastHash to null
      const delDeadline = Date.now() + 2_000;
      while (regLive.get(wLive.id)?.lastHash !== null && Date.now() < delDeadline) {
        await new Promise<void>((r) => { setImmediate(r); });
      }
      expect(regLive.get(wLive.id)?.lastHash).toBeNull();
      expect(liveEvents).toHaveLength(0);

      // External recreation after live own-delete triggers live 'created' event via parent fallback
      const waitCreated = nextLive();
      writeFileSync(liveFile, 'recreated-live-content\n');
      const createdLive = await waitCreated;
      expect(createdLive.path).toBe('live-del.txt');
      expect(createdLive.eventKind).toBe('created');
      regLive.clear();

      // Case 3: Dangling symlink replacement after own-delete is NOT falsely suppressed as 'absent'
      const dangleFile = join(ws, 'dangle.txt');
      writeFileSync(dangleFile, 'real-before-dangle\n');
      const regDangle = new WatcherRegistry(db, { enableLiveWatch: false });
      registries.push(regDangle);
      const wDangle = regDangle.register({ workspaceRoot: ws, path: 'dangle.txt', kind: 'file', debounceMs: 0 });
      expect(wDangle.lastHash).not.toBeNull();

      unlinkSync(dangleFile);
      regDangle.noteOwnWrite(dangleFile);
      symlinkSync(join(ws, 'nonexistent-target.txt'), dangleFile);

      const dangleChanges = regDangle.poll();
      expect(dangleChanges).toHaveLength(1);
      expect(dangleChanges[0]!.path).toBe('dangle.txt');
      expect(dangleChanges[0]!.eventKind).toBe('deleted');
      regDangle.clear();

      // Case 4: Registering an in-workspace symlink initializes lastHash: null and poll() returns []
      const realTarget = join(ws, 'real.txt');
      const linkPath = join(ws, 'link.txt');
      writeFileSync(realTarget, 'real-file-contents\n');
      symlinkSync(realTarget, linkPath);

      const regSymInit = new WatcherRegistry(db, { enableLiveWatch: false });
      registries.push(regSymInit);
      const wSymInit = regSymInit.register({ workspaceRoot: ws, path: 'link.txt', kind: 'file', debounceMs: 0 });
      expect(wSymInit.lastHash).toBeNull();
      expect(regSymInit.poll()).toEqual([]);

      writeFileSync(realTarget, 'real-file-mutated\n');
      expect(regSymInit.poll()).toEqual([]);
      regSymInit.clear();

      // Case 5 (Area 5 R3 P2): Live fs.watch directory callback ignores in-workspace directory symlinks
      // without escaping record.path or leaking kernel watch handles
      const srcDir = join(ws, 'src-scoped');
      const sibDir = join(ws, 'sibling-tree');
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(join(sibDir, 'a'), { recursive: true });
      mkdirSync(join(sibDir, 'b'), { recursive: true });
      let resolveRealFile: ((c: WatcherChange) => void) | null = null;
      const realFileEv = new Promise<WatcherChange>((r) => { resolveRealFile = r; });
      const dbScoped = new Database(':memory:');
      const regScoped = new WatcherRegistry(dbScoped, {
        enableLiveWatch: true,
        onChanges: (changes) => {
          for (const ch of changes) {
            if (ch.path === 'src-scoped/canary.txt' && resolveRealFile) {
              const fn = resolveRealFile;
              resolveRealFile = null;
              fn(ch);
            }
          }
        },
      });
      registries.push(regScoped);
      try {
        regScoped.register({ workspaceRoot: ws, path: 'src-scoped', kind: 'directory', recursive: true, debounceMs: 0 });
        expect(regScoped.activeHandleCount()).toBe(1);

        // Create in-workspace directory symlinks pointing to sibling-tree and ws root
        symlinkSync(sibDir, join(srcDir, 'escape-sib'));
        symlinkSync(ws, join(srcDir, 'escape-root'));
        // Write a real file inside src-scoped so we synchronously prove the fs.watch callback has drained
        writeFileSync(join(srcDir, 'canary.txt'), 'ok\n');
        const canary = await realFileEv;
        expect(canary.path).toBe('src-scoped/canary.txt');
        // Handle count MUST still be 1 (zero handles attached to sibling-tree or ws root!)
        expect(regScoped.activeHandleCount()).toBe(1);
        unlinkSync(join(srcDir, 'escape-sib'));
        unlinkSync(join(srcDir, 'escape-root'));
        expect(regScoped.activeHandleCount()).toBe(1);
      } finally {
        regScoped.clear();
        dbScoped.close();
      }
    } finally {
      for (const reg of registries) reg.clear();
      rmSync(rootTmp, { recursive: true, force: true });
      db.close();
    }
  });

  test('regressions: FIFO O_NONBLOCK, lstatSync EACCES/ENAMETOOLONG safety, live file-to-symlink deletion event, and orphan descendant handle pruning', async () => {
    const db = new Database(':memory:');
    const rootTmp = mkdtempSync(join(tmpdir(), 'gv-watch-a5r4-'));
    const ws = realpathSync(mkdirSync(join(rootTmp, 'ws'), { recursive: true }) ?? join(rootTmp, 'ws'));
    const outside = realpathSync(mkdirSync(join(rootTmp, 'outside'), { recursive: true }) ?? join(rootTmp, 'outside'));
    const noAccessDir = join(ws, 'locked-dir');
    const registries: WatcherRegistry[] = [];
    type R4Internals = {
      liveHandles: Map<string, Map<string, FSWatcher>>;
      fileHashes: Map<string, Map<string, string | null>>;
    };

    try {
      // 1. Finding 1: FIFO in watched workspace never hangs poll() or register()
      const mkfifoPath = Bun.which('mkfifo');
      if (mkfifoPath) {
        const fifoPath = join(ws, 'event.fifo');
        expect(Bun.spawnSync([mkfifoPath, fifoPath]).exitCode).toBe(0);
        const regFifo = new WatcherRegistry(db, { enableLiveWatch: false });
        registries.push(regFifo);
        const wf = regFifo.register({ workspaceRoot: ws, path: 'event.fifo', kind: 'file', debounceMs: 0 });
        expect(wf.lastHash).toBeNull();
        expect(regFifo.poll()).toEqual([]);
        regFifo.clear();
      }

      // 2. Finding 4a: fileStamp handles ENAMETOOLONG and EACCES without throwing
      const regErr = new WatcherRegistry(db, { enableLiveWatch: false });
      registries.push(regErr);
      expect(() => regErr.noteOwnWrite(join(ws, 'x'.repeat(500)))).not.toThrow();

      mkdirSync(noAccessDir, { recursive: true });
      writeFileSync(join(noAccessDir, 'hidden.txt'), 'secret\n');
      chmodSync(noAccessDir, 0o000);
      expect(() => regErr.noteOwnWrite(join(noAccessDir, 'hidden.txt'))).not.toThrow();
      chmodSync(noAccessDir, 0o700);
      regErr.clear();

      // 3. Finding 4b: live fs.watch directory watcher emits 'deleted' and clears fileHashes when a tracked regular file is replaced by a symlink (outside or inside workspace)
      const dirSymOut = join(ws, 'dir-sym-out');
      const dirSymIn = join(ws, 'dir-sym-in');
      mkdirSync(dirSymOut, { recursive: true });
      mkdirSync(dirSymIn, { recursive: true });
      const trackedOut = join(dirSymOut, 'tracked-out.txt');
      const trackedIn = join(dirSymIn, 'tracked-in.txt');
      const inTarget = join(ws, 'in-target.txt');
      const outTarget = join(outside, 'out-target.txt');
      writeFileSync(trackedOut, 'tracked-out-v1\n');
      writeFileSync(trackedIn, 'tracked-in-v1\n');
      writeFileSync(inTarget, 'in-target\n');
      writeFileSync(outTarget, 'out-target\n');

      // 3a. Out-of-workspace symlink replacing tracked regular file
      const outDb = new Database(':memory:');
      try {
        let resolveOut: ((c: WatcherChange) => void) | null = null;
        const waitOutDel = new Promise<WatcherChange>((resolve) => { resolveOut = resolve; });
        const regOut = new WatcherRegistry(outDb, {
          enableLiveWatch: true,
          onChanges: (changes) => {
            for (const ch of changes) {
              if (ch.path === 'dir-sym-out/tracked-out.txt' && resolveOut) {
                const fn = resolveOut;
                resolveOut = null;
                fn(ch);
              }
            }
          },
        });
        registries.push(regOut);
        const wOut = regOut.register({ workspaceRoot: ws, path: 'dir-sym-out', kind: 'directory', recursive: true, debounceMs: 0 });
        const outInternals = regOut as unknown as R4Internals;
        expect(outInternals.fileHashes.get(wOut.id)?.has(trackedOut)).toBe(true);

        const tmpLinkOut = join(ws, '.tmp-link-out');
        symlinkSync(outTarget, tmpLinkOut);
        renameSync(tmpLinkOut, trackedOut);
        const outDelEv = await waitOutDel;
        expect(outDelEv.eventKind).toBe('deleted');
        expect(outDelEv.currentHash).toBeNull();
        expect(outInternals.fileHashes.get(wOut.id)?.has(trackedOut)).toBe(false);
        regOut.clear();
      } finally {
        outDb.close();
      }

      // 3b. In-workspace symlink replacing tracked regular file
      const inDb = new Database(':memory:');
      try {
        let resolveIn: ((c: WatcherChange) => void) | null = null;
        const waitInDel = new Promise<WatcherChange>((resolve) => { resolveIn = resolve; });
        const regIn = new WatcherRegistry(inDb, {
          enableLiveWatch: true,
          onChanges: (changes) => {
            for (const ch of changes) {
              if (ch.path === 'dir-sym-in/tracked-in.txt' && resolveIn) {
                const fn = resolveIn;
                resolveIn = null;
                fn(ch);
              }
            }
          },
        });
        registries.push(regIn);
        const wIn = regIn.register({ workspaceRoot: ws, path: 'dir-sym-in', kind: 'directory', recursive: true, debounceMs: 0 });
        const inInternals = regIn as unknown as R4Internals;
        expect(inInternals.fileHashes.get(wIn.id)?.has(trackedIn)).toBe(true);

        const tmpLinkIn = join(ws, '.tmp-link-in');
        symlinkSync(inTarget, tmpLinkIn);
        renameSync(tmpLinkIn, trackedIn);
        const inDelEv = await waitInDel;
        expect(inDelEv.eventKind).toBe('deleted');
        expect(inDelEv.currentHash).toBeNull();
        expect(inInternals.fileHashes.get(wIn.id)?.has(trackedIn)).toBe(false);
        regIn.clear();
      } finally {
        inDb.close();
      }

      // 4. Finding 4c: orphan descendant handle pruning when intermediate directory handle was already removed
      const orphanDb = new Database(':memory:');
      try {
        const dirOrphan = join(ws, 'dir-orphan');
        const parentSub = join(dirOrphan, 'sub-parent');
        const childSub = join(parentSub, 'deep-child');
        mkdirSync(childSub, { recursive: true });
        const regOrphan = new WatcherRegistry(orphanDb, { enableLiveWatch: true });
        registries.push(regOrphan);
        const wOrphan = regOrphan.register({ workspaceRoot: ws, path: 'dir-orphan', kind: 'directory', recursive: true, debounceMs: 0 });
        const orphanInternals = regOrphan as unknown as R4Internals;
        const orphanHandles = orphanInternals.liveHandles.get(wOrphan.id)!;
        expect(orphanHandles.has(parentSub)).toBe(true);
        expect(orphanHandles.has(childSub)).toBe(true);

        // Simulate parentSub handle having been removed earlier by w.on('error') while childSub handle remains
        orphanHandles.get(parentSub)!.close();
        orphanHandles.delete(parentSub);
        expect(orphanHandles.has(parentSub)).toBe(false);
        expect(orphanHandles.has(childSub)).toBe(true);

        // Delete subtree so dir-orphan live watcher fires for 'sub-parent' -> must still prune orphaned childSub handle
        rmSync(parentSub, { recursive: true, force: true });
        const orphanDeadline = Date.now() + 2_000;
        while (orphanHandles.has(childSub) && Date.now() < orphanDeadline) {
          await new Promise<void>((r) => { setImmediate(r); });
        }
        expect(orphanHandles.has(childSub)).toBe(false);
        regOrphan.clear();
      } finally {
        orphanDb.close();
      }
    } finally {
      try { chmodSync(noAccessDir, 0o700); } catch { /* ignore */ }
      for (const reg of registries) reg.clear();
      rmSync(rootTmp, { recursive: true, force: true });
      db.close();
    }
  });

  test('regressions: evaluateSinglePath isolates leaf symlinks without touching targets and cancels pending debounce timers on symlink/deletion', async () => {
    type R5Internals = {
      fileHashes: Map<string, Map<string, string | null>>;
      debounceTimers: Map<string, ReturnType<typeof setTimeout>>;
      evaluateSinglePath: (watcherId: string, fullPath: string) => WatcherChange | null;
      schedulePathCheck: (watcherId: string, fullPath: string) => void;
    };

    const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), 'gv-watch-a5r5-')));
    const ws = join(rootTmp, 'ws');
    const outside = join(rootTmp, 'outside');
    const dir = join(ws, 'dir');
    const subDir = join(dir, 'sub');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const aPath = join(dir, 'a.txt');
    const bPath = join(dir, 'b.txt');
    const cPath = join(dir, 'c.txt');
    const dPath = join(dir, 'd.txt');
    const subFile = join(subDir, 'nested.txt');
    const outPath = join(outside, 'x.txt');
    writeFileSync(aPath, 'alpha-content\n');
    writeFileSync(bPath, 'beta-content\n');
    writeFileSync(cPath, 'gamma-content\n');
    writeFileSync(dPath, 'delta-content\n');
    writeFileSync(subFile, 'nested-content\n');
    writeFileSync(outPath, 'outside-secret\n');

    const db = new Database(':memory:');
    const emitted: WatcherChange[] = [];
    const reg = new WatcherRegistry(db, {
      enableLiveWatch: true,
      onChanges: (changes) => { emitted.push(...changes); },
    });
    try {
      const w = reg.register({
        workspaceRoot: ws,
        path: 'dir',
        kind: 'directory',
        recursive: true,
        debounceMs: 30_000,
      });
      const internals = reg as unknown as R5Internals;
      const hashMap = internals.fileHashes.get(w.id)!;
      const bHashBefore = hashMap.get(bPath);
      expect(bHashBefore).toBeTruthy();
      expect(hashMap.has(aPath)).toBe(true);
      expect(hashMap.has(cPath)).toBe(true);
      expect(hashMap.has(dPath)).toBe(true);
      expect(hashMap.has(subFile)).toBe(true);

      // 1. Replacing tracked a.txt with an in-workspace symlink to b.txt emits 'deleted' for dir/a.txt ONLY
      //    and leaves dir/b.txt untouched in fileHashes with ZERO forged events for dir/b.txt
      unlinkSync(aPath);
      symlinkSync(bPath, aPath);
      const changeIn = internals.evaluateSinglePath(w.id, aPath);
      expect(changeIn).not.toBeNull();
      expect(changeIn!.eventKind).toBe('deleted');
      expect(changeIn!.path).toBe('dir/a.txt');
      expect(changeIn!.currentHash).toBeNull();
      expect(hashMap.has(aPath)).toBe(false);
      expect(hashMap.get(bPath)).toBe(bHashBefore);
      // Second evaluation must be a no-op (never touches b.txt)
      expect(internals.evaluateSinglePath(w.id, aPath)).toBeNull();
      expect(hashMap.get(bPath)).toBe(bHashBefore);

      // 2. Replacing tracked c.txt with an out-of-workspace symlink emits 'deleted' for dir/c.txt
      unlinkSync(cPath);
      symlinkSync(outPath, cPath);
      const changeOut = internals.evaluateSinglePath(w.id, cPath);
      expect(changeOut).not.toBeNull();
      expect(changeOut!.eventKind).toBe('deleted');
      expect(changeOut!.path).toBe('dir/c.txt');
      expect(changeOut!.currentHash).toBeNull();
      expect(hashMap.has(cPath)).toBe(false);
      expect(hashMap.get(bPath)).toBe(bHashBefore);

      // 3. Pending per-path debounce timer on d.txt is cancelled when d.txt is replaced by a symlink
      let resolveCanary: ((c: WatcherChange) => void) | null = null;
      const waitForCanary = (targetRel: string): Promise<WatcherChange> =>
        new Promise<WatcherChange>((resolve) => {
          resolveCanary = (ch) => {
            if (ch.path === targetRel) {
              resolveCanary = null;
              resolve(ch);
            }
          };
        });
      const canaryDb = new Database(':memory:');
      const canaryReg = new WatcherRegistry(canaryDb, {
        enableLiveWatch: true,
        onChanges: (changes) => {
          for (const ch of changes) resolveCanary?.(ch);
        },
      });
      try {
        canaryReg.register({ workspaceRoot: ws, path: 'dir', kind: 'directory', recursive: true, debounceMs: 0 });

        const dKey = `${w.id}::${dPath}`;
        internals.schedulePathCheck(w.id, dPath);
        expect(internals.debounceTimers.has(dKey)).toBe(true);

        const waitCanaryD = waitForCanary('dir/canary-d.txt');
        const tmpLink = join(ws, '.tmp-link-d');
        symlinkSync(bPath, tmpLink);
        renameSync(tmpLink, dPath);
        writeFileSync(join(dir, 'canary-d.txt'), 'drain\n');
        await waitCanaryD;

        const dDeadline = Date.now() + 6_000;
        while (internals.debounceTimers.has(dKey) && Date.now() < dDeadline) {
          await new Promise<void>((r) => { setImmediate(r); });
        }
        expect(internals.debounceTimers.has(dKey)).toBe(false);
        expect(hashMap.get(bPath)).toBe(bHashBefore);
        expect(emitted.filter((c) => c.path === 'dir/b.txt')).toHaveLength(0);

        // 4. Pending per-path debounce timer under deleted subdir sub/ is cancelled on subdir removal
        const subFileKey = `${w.id}::${subFile}`;
        internals.schedulePathCheck(w.id, subFile);
        expect(internals.debounceTimers.has(subFileKey)).toBe(true);

        const waitCanarySub = waitForCanary('dir/canary-sub.txt');
        rmSync(subDir, { recursive: true, force: true });
        writeFileSync(join(dir, 'canary-sub.txt'), 'drain\n');
        await waitCanarySub;

        const subDeadline = Date.now() + 6_000;
        while (internals.debounceTimers.has(subFileKey) && Date.now() < subDeadline) {
          await new Promise<void>((r) => { setImmediate(r); });
        }
        expect(internals.debounceTimers.has(subFileKey)).toBe(false);
        expect(hashMap.get(bPath)).toBe(bHashBefore);
      } finally {
        canaryReg.clear();
        canaryDb.close();
      }
    } finally {
      reg.clear();
      rmSync(rootTmp, { recursive: true, force: true });
      db.close();
    }
  });

  test('regression: probeRegularFileSafe uses bigint lstatSync/fstatSync to detect 64-bit inode/dev swaps and bigint size limits', () => {
    const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), 'gv-watch-a5r6-')));
    try {
      // 1. Real filesystem sanity check
      const realFile = join(rootTmp, 'hello.txt');
      writeFileSync(realFile, 'bigint-probe-ok\n');
      const realProbe = probeRegularFileSafe(realFile);
      expect(realProbe.kind).toBe('file');

      // 2. 64-bit inode swap above Number.MAX_SAFE_INTEGER (2^60 + 1 vs 2^60 + 2 round to the SAME JS Number!)
      const inoA = (1n << 60n) + 1n;
      const inoB = (1n << 60n) + 2n;
      expect(Number(inoA)).toBe(Number(inoB)); // confirms Number comparison would have silently missed this!

      const devA = (1n << 60n) + 3n;
      const devB = (1n << 60n) + 4n;
      expect(Number(devA)).toBe(Number(devB));

      let sawLstatBigint = false;
      let sawFstatBigint = false;
      let closedFd = -1;
      const payload = Buffer.from('exact-64bit-inode-content');

      const makeOps = (cfg: {
        readonly preIno: bigint;
        readonly preDev: bigint;
        readonly preSize: bigint;
        readonly postIno: bigint;
        readonly postDev: bigint;
        readonly postSize: bigint;
      }): ProbeRegularFileFsOps => {
        let didRead = false;
        return {
          lstatSync: (_p, opts) => {
            sawLstatBigint = opts.bigint === true;
            return {
              isSymbolicLink: () => false,
              isFile: () => true,
              size: cfg.preSize,
              ino: cfg.preIno,
              dev: cfg.preDev,
            };
          },
          openSync: () => 42,
          fstatSync: (_fd, opts) => {
            sawFstatBigint = opts.bigint === true;
            return {
              isFile: () => true,
              size: cfg.postSize,
              ino: cfg.postIno,
              dev: cfg.postDev,
            };
          },
          readSync: (_fd, buf) => {
            if (didRead) return 0;
            didRead = true;
            payload.copy(buf, 0);
            return payload.length;
          },
          closeSync: (fd) => {
            closedFd = fd;
          },
        };
      };

      // 2a. Distinct 64-bit ino -> MUST return 'absent' and close fd
      const inoMismatch = probeRegularFileSafe(
        '/virtual/file',
        makeOps({ preIno: inoA, preDev: devA, preSize: 25n, postIno: inoB, postDev: devA, postSize: 25n }),
      );
      expect(sawLstatBigint).toBe(true);
      expect(sawFstatBigint).toBe(true);
      expect(inoMismatch).toEqual({ kind: 'absent' });
      expect(closedFd).toBe(42);

      // 2b. Distinct 64-bit dev -> MUST return 'absent'
      closedFd = -1;
      const devMismatch = probeRegularFileSafe(
        '/virtual/file',
        makeOps({ preIno: inoA, preDev: devA, preSize: 25n, postIno: inoA, postDev: devB, postSize: 25n }),
      );
      expect(devMismatch).toEqual({ kind: 'absent' });
      expect(closedFd).toBe(42);

      // 2c. Matching 64-bit ino & dev -> hashes cleanly
      closedFd = -1;
      const matched = probeRegularFileSafe(
        '/virtual/file',
        makeOps({ preIno: inoA, preDev: devA, preSize: BigInt(payload.length), postIno: inoA, postDev: devA, postSize: BigInt(payload.length) }),
      );
      expect(matched.kind).toBe('file');
      expect(closedFd).toBe(42);

      // 2d. Oversized pre.size (bigint > 16 MiB) -> returns 'oversized' before opening fd
      let opened = false;
      const preOversized = probeRegularFileSafe('/virtual/big', {
        ...makeOps({
          preIno: inoA,
          preDev: devA,
          preSize: BigInt(16 * 1024 * 1024) + 1n,
          postIno: inoA,
          postDev: devA,
          postSize: 0n,
        }),
        openSync: () => {
          opened = true;
          return 99;
        },
      });
      expect(preOversized).toEqual({ kind: 'oversized' });
      expect(opened).toBe(false);

      // 2e. Oversized post st.size (bigint > 16 MiB) -> returns 'oversized' and closes fd
      closedFd = -1;
      const postOversized = probeRegularFileSafe(
        '/virtual/grown',
        makeOps({
          preIno: inoA,
          preDev: devA,
          preSize: 10n,
          postIno: inoA,
          postDev: devA,
          postSize: BigInt(16 * 1024 * 1024) + 1n,
        }),
      );
      expect(postOversized).toEqual({ kind: 'oversized' });
      expect(closedFd).toBe(42);
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  test('regression: loadFromDb orders same-ms watchers deterministically newest-first by rowid DESC', () => {
    const db = new Database(':memory:');
    const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), 'gv-watch-r11-')));
    try {
      const f1 = join(rootTmp, 'one.txt');
      const f2 = join(rootTmp, 'two.txt');
      writeFileSync(f1, 'one\n');
      writeFileSync(f2, 'two\n');

      const reg1 = new WatcherRegistry(db, { enableLiveWatch: false });
      const w1 = reg1.register({ workspaceRoot: rootTmp, path: 'one.txt', kind: 'file' });
      const w2 = reg1.register({ workspaceRoot: rootTmp, path: 'two.txt', kind: 'file' });
      reg1.clear();

      db.query('UPDATE mod_watchers SET updated_at = ? WHERE id IN (?, ?)').run(1_700_000_000_000, w1.id, w2.id);

      const reg2 = new WatcherRegistry(db, { enableLiveWatch: false });
      const loaded = reg2.list();
      expect(loaded.map((w) => w.id)).toEqual([w2.id, w1.id]);
      reg2.clear();
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
      db.close();
    }
  });

  test('regression: clear() prevents SQLite resurrection, redacts label/lastError, and createWatchersModule clears poller & preserves injected registry', async () => {
    const db = new Database(':memory:');
    const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), 'gv-watch-r15-')));
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    try {
      const labelSecret = ['pass', 'word', '=', 'watch_lbl_secret_r15'].join('');
      const errSecret = ['pass', 'word', '=', 'watch_err_secret_r15'].join('');

      // 1. Redaction of label and lastError (both in-memory and in SQLite)
      const reg = new WatcherRegistry(db, { enableLiveWatch: true });
      const missingSubPath = `missing_${errSecret}/target.txt`;
      const rec = reg.register({
        workspaceRoot: rootTmp,
        path: missingSubPath,
        label: `Config watch ${labelSecret}`,
        kind: 'file',
      });
      expect(rec.label).not.toContain('watch_lbl_secret_r15');
      expect(rec.label).toContain('[REDACTED');
      expect(rec.state).toBe('degraded');
      expect(rec.lastError ?? '').not.toContain('watch_err_secret_r15');
      expect(rec.lastError ?? '').toContain('[REDACTED');

      const dbRow = db.query<{ label: string; last_error: string | null }, [string]>(
        'SELECT label, last_error FROM mod_watchers WHERE id = ?',
      ).get(rec.id)!;
      expect(dbRow.label).not.toContain('watch_lbl_secret_r15');
      expect(dbRow.label).toContain('[REDACTED');
      expect(dbRow.last_error ?? '').not.toContain('watch_err_secret_r15');
      expect(dbRow.last_error ?? '').toContain('[REDACTED');

      // 2. Post-clear() methods NEVER resurrect rows from SQLite and register() throws closed error
      reg.clear();
      expect(reg.list()).toEqual([]);
      expect(reg.get(rec.id)).toBeUndefined();
      expect(reg.pause(rec.id)).toBeUndefined();
      expect(reg.resume(rec.id)).toBeUndefined();
      expect(reg.poll()).toEqual([]);
      expect(() =>
        reg.register({ workspaceRoot: rootTmp, path: 'another.txt', kind: 'file' }),
      ).toThrow(/closed/i);

      // 3. createWatchersModule: re-setup clears prior poller interval, guards stale/post-dispose callbacks,
      //    and preserves injected registry vs recreating DB-backed registry on re-setup
      const capturedIntervals: Array<{ id: number; fn: () => void }> = [];
      const clearedIds: number[] = [];
      let nextIntervalId = 1;
      globalThis.setInterval = ((fn: () => void) => {
        const id = nextIntervalId++;
        capturedIntervals.push({ id, fn });
        return { id, unref: () => {} } as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval;
      globalThis.clearInterval = ((handle: unknown) => {
        const h = handle as { id?: number } | undefined;
        if (h?.id !== undefined) clearedIds.push(h.id);
      }) as typeof clearInterval;

      const watchedFile = join(rootTmp, 'tracked.txt');
      writeFileSync(watchedFile, 'v1\n');
      const seenChanges: WatcherChange[][] = [];
      const readyRegs: Array<WatcherRegistry | null> = [];
      const modDb = createWatchersModule(db, {
        enableLiveWatch: false,
        pollIntervalMs: 1_000,
        onChanges: (changes) => {
          seenChanges.push([...changes]);
        },
        onReady: (r) => {
          readyRegs.push(r);
        },
      });
      const fakeCtx = {
        registerRpc: () => {},
        publishEvent: (event: unknown) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      } as Parameters<typeof modDb.setup>[0];

      modDb.setup(fakeCtx);
      expect(capturedIntervals).toHaveLength(1);
      // Calling setup() again without dispose() MUST clear interval #1 (no leak!)
      modDb.setup(fakeCtx);
      expect(capturedIntervals).toHaveLength(2);
      expect(clearedIds).toContain(1);

      const activeReg = readyRegs[readyRegs.length - 1]!;
      activeReg.register({ workspaceRoot: rootTmp, path: 'tracked.txt', kind: 'file' });
      writeFileSync(watchedFile, 'v2\n');

      // Invoking stale gen-1 callback MUST be a no-op!
      capturedIntervals[0]!.fn();
      expect(seenChanges).toHaveLength(0);

      // Invoking current gen-2 callback detects change asynchronously
      await capturedIntervals[1]!.fn();
      expect(seenChanges).toHaveLength(1);

      // After dispose(), interval #2 is cleared and invoking gen-2 callback is a no-op
      modDb.dispose?.();
      expect(clearedIds).toContain(2);
      writeFileSync(watchedFile, 'v3\n');
      await capturedIntervals[1]!.fn();
      expect(seenChanges).toHaveLength(1);

      // Re-setup DB-backed module constructs a fresh usable WatcherRegistry
      modDb.setup(fakeCtx);
      const reopenedReg = readyRegs[readyRegs.length - 1]!;
      expect(reopenedReg).not.toBe(activeReg);
      expect(reopenedReg.list().length).toBeGreaterThan(0);
      modDb.dispose?.();

      // Injected WatcherRegistry is NOT nulled on dispose() (never replaced with disconnected memory registry)
      const injected = new WatcherRegistry(db, { enableLiveWatch: false });
      const injectedReady: Array<WatcherRegistry | null> = [];
      const modInjected = createWatchersModule(injected, {
        onReady: (r) => injectedReady.push(r),
      });
      modInjected.setup(fakeCtx);
      modInjected.dispose?.();
      modInjected.setup(fakeCtx);
      expect(injectedReady[0]).toBe(injected);
      expect(injectedReady[1]).toBeNull();
      expect(injectedReady[2]).toBe(injected);
      modInjected.dispose?.();
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      rmSync(rootTmp, { recursive: true, force: true });
      db.close();
    }
  });

  test('regression: WatcherRegistry.remove() returns false and preserves DB rows after clear()', () => {
    const db = new Database(':memory:');
    const rootTmp = mkdtempSync(join(tmpdir(), 'gv-watcher-r16-'));
    try {
      writeFileSync(join(rootTmp, 'keep.txt'), 'hello\n');
      const reg = new WatcherRegistry(db, { enableLiveWatch: false });
      const rec = reg.register({ workspaceRoot: rootTmp, path: 'keep.txt', kind: 'file' });

      reg.clear();
      expect(reg.remove(rec.id)).toBe(false);

      const reopened = new WatcherRegistry(db, { enableLiveWatch: false });
      expect(reopened.get(rec.id)?.id).toBe(rec.id);
      reopened.clear();
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
      db.close();
    }
  });

  test('6 regression: createWatchersModule guards all 6 RPCs with disposed + generation assertActive()', async () => {
    const db = new Database(':memory:');
    const rootTmp = mkdtempSync(join(tmpdir(), 'gv-watcher-r19-6-'));
    try {
      writeFileSync(join(rootTmp, 'file.txt'), 'v1\n');
      const mod = createWatchersModule(db, { enableLiveWatch: false });
      const mount = () => {
        const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
        mod.setup({
          registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
          publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
        });
        return rpcs;
      };

      const gen1 = mount();
      expect(gen1.size).toBe(6);
      const created = (await gen1.get('watchers.register')!({
        workspaceRoot: rootTmp,
        path: 'file.txt',
        kind: 'file',
      })) as { id: string };

      mod.dispose?.();

      const rpcCalls: Array<[string, unknown]> = [
        ['watchers.register', { workspaceRoot: rootTmp, path: 'file.txt', kind: 'file' }],
        ['watchers.list', {}],
        ['watchers.poll', {}],
        ['watchers.pause', { id: created.id }],
        ['watchers.resume', { id: created.id }],
        ['watchers.remove', { id: created.id }],
      ];
      for (const [method, input] of rpcCalls) {
        await expect(gen1.get(method)!(input)).rejects.toThrow(/disposed/i);
      }

      // Re-setup creates gen-2: gen-2 works, stale gen-1 RPCs STILL reject with /disposed/i!
      const gen2 = mount();
      const listed = (await gen2.get('watchers.list')!({})) as { watchers: Array<{ id: string }> };
      expect(listed.watchers.some((w) => w.id === created.id)).toBe(true);
      for (const [method, input] of rpcCalls) {
        await expect(gen1.get(method)!(input)).rejects.toThrow(/disposed/i);
      }

      mod.dispose?.();
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
      db.close();
    }
  });

  test('async chunked hashing yields every 16 files, degradedOnly skips healthy fs.watch watchers, and events emit without mod-triggers', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-watch-5b-'));
    try {
      const healthyDir = join(ws, 'healthy');
      const degradedDir = join(ws, 'degraded');
      mkdirSync(healthyDir, { recursive: true });
      mkdirSync(degradedDir, { recursive: true });

      // Create 36 files inside degradedDir so chunked async walk yields at least twice (every 16 files)
      for (let i = 0; i < 36; i += 1) {
        writeFileSync(join(degradedDir, `file_${String(i).padStart(2, '0')}.txt`), `initial-${i}\n`);
      }
      writeFileSync(join(healthyDir, 'live.txt'), 'live-v1\n');

      // 1. probeRegularFileSafeAsync matches sync SHA-256 hash
      const syncProbe = probeRegularFileSafe(join(healthyDir, 'live.txt'));
      const asyncProbe = await probeRegularFileSafeAsync(join(healthyDir, 'live.txt'));
      expect(asyncProbe).toEqual(syncProbe);

      // 2. Async chunked walk yields every 16 files and detects changes
      const regDegraded = new WatcherRegistry(db, { enableLiveWatch: false });
      const wDeg = regDegraded.register({ workspaceRoot: ws, path: 'degraded', kind: 'directory' });
      expect(regDegraded.isWatcherDegradedOrUnwatched(wDeg.id)).toBe(true);

      writeFileSync(join(degradedDir, 'file_05.txt'), 'updated-05\n');
      writeFileSync(join(degradedDir, 'file_30.txt'), 'updated-30\n');
      const yieldMarks: number[] = [];
      const degChanges = await regDegraded.pollAsync({
        degradedOnly: true,
        onYield: (count) => yieldMarks.push(count),
      });
      expect(yieldMarks).toEqual([16, 32]);
      expect(degChanges.map((c) => c.path).sort()).toEqual(['degraded/file_05.txt', 'degraded/file_30.txt']);
      regDegraded.clear();

      // 3. degradedOnly: true SKIPS healthy live fs.watch watchers
      const dbLive = new Database(':memory:');
      try {
        const regLive = new WatcherRegistry(dbLive, { enableLiveWatch: true });
        const wLive = regLive.register({ workspaceRoot: ws, path: 'healthy', kind: 'directory', debounceMs: 5_000 });
        expect(regLive.isWatcherDegradedOrUnwatched(wLive.id)).toBe(false);
        writeFileSync(join(healthyDir, 'live.txt'), 'live-v2\n');
        // Periodic degradedOnly scan skips healthy fs.watch watcher completely!
        const skipped = await regLive.pollAsync({ degradedOnly: true });
        expect(skipped).toEqual([]);
        // Full explicit pollAsync() still finds the change
        const full = await regLive.pollAsync({ degradedOnly: false });
        expect(full.map((c) => c.path)).toEqual(['healthy/live.txt']);
        regLive.clear();
      } finally {
        dbLive.close();
      }

      // 4. Watcher change events emit via subscribe / onChange / publishWatcherEvent / ModuleContext.publishEvent
      //    EVEN WHEN mod-triggers (onChanges) is NOT wired!
      const dbBus = new Database(':memory:');
      try {
        const observedOnChange: WatcherChange[] = [];
        const observedBusEvents: WatcherChangeEvent[] = [];
        const observedSubscribed: WatcherChangeEvent[] = [];
        const publishedSessionEvents: unknown[] = [];
        let readyReg: WatcherRegistry | null = null;
        const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();

        const modNoTriggers = createWatchersModule(dbBus, {
          enableLiveWatch: false,
          // Deliberately OMIT onChanges (mod-triggers disabled)
          onChange: (ch) => { observedOnChange.push(ch); },
          publishWatcherEvent: (ev) => { observedBusEvents.push(ev); },
          mapToSessionEvent: (ev) => ({
            type: 'fleet.removed',
            nodeId: `watcher:${ev.changes[0]?.path ?? 'none'}`,
          }),
          onReady: (r) => { readyReg = r; },
        });
        modNoTriggers.setup({
          registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
          publishEvent: (event) => {
            publishedSessionEvents.push(event);
            return { seq: publishedSessionEvents.length, eventId: `e${publishedSessionEvents.length}`, ts: Date.now(), event };
          },
        });

        const unsub = readyReg!.subscribe((ev) => { observedSubscribed.push(ev); });
        await rpcs.get('watchers.register')!({ workspaceRoot: ws, path: 'healthy/live.txt', kind: 'file' });
        writeFileSync(join(healthyDir, 'live.txt'), 'live-v3\n');
        const pollRes = (await rpcs.get('watchers.poll')!({})) as { changes: WatcherChange[] };
        expect(pollRes.changes).toHaveLength(1);
        expect(observedOnChange).toHaveLength(1);
        expect(observedBusEvents).toHaveLength(1);
        expect(observedBusEvents[0]!.type).toBe('watcher.changed');
        expect(observedSubscribed).toHaveLength(1);
        expect(publishedSessionEvents).toEqual([{ type: 'fleet.removed', nodeId: 'watcher:healthy/live.txt' }]);
        expect(readyReg!.getRecentEvents()).toHaveLength(1);

        unsub();
        modNoTriggers.dispose?.();
      } finally {
        dbBus.close();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });
});
