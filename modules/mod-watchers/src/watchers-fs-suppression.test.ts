import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWatchersModule, WatcherRegistry, type WatcherChange, type WatcherChangeEvent, type WatcherRegistryOptions } from './index.ts';

let db: Database;
let top: string;
let ws: string;
let outside: string;
const registries: WatcherRegistry[] = [];

beforeEach(() => {
  db = new Database(':memory:');
  top = realpathSync(mkdtempSync(join(tmpdir(), 'gv-watch-')));
  ws = join(top, 'ws');
  outside = join(top, 'outside');
  mkdirSync(ws);
  mkdirSync(outside);
});

afterEach(() => {
  for (const reg of registries.splice(0)) reg.clear();
  rmSync(top, { recursive: true, force: true });
  db.close();
});

function open(options?: WatcherRegistryOptions): WatcherRegistry {
  const reg = new WatcherRegistry(db, options);
  registries.push(reg);
  return reg;
}

/** One that tells by itself, and what it tells next about a path, or about a path with this text in it. */
function openLive(): { readonly reg: WatcherRegistry; readonly told: readonly WatcherChange[]; readonly next: (path: string, text?: string) => Promise<WatcherChange> } {
  const told: WatcherChange[] = [];
  const waiting = new Map<string, { readonly hash: string | undefined; readonly resolve: (change: WatcherChange) => void }>();
  const reg = open({
    onChanges: (changes) => {
      for (const change of changes) {
        told.push(change);
        const { hash, resolve } = waiting.get(change.path) ?? {};
        if (hash !== undefined && hash !== change.currentHash) continue;
        waiting.delete(change.path);
        resolve?.(change);
      }
    },
  });
  return { reg, told, next: (path, text) => new Promise((resolve) => {
    waiting.set(path, { hash: text === undefined ? undefined : createHash('sha256').update(text).digest('hex'), resolve });
  }) };
}

const inShort = (changes: readonly WatcherChange[]): string[] => changes.map(({ path, eventKind }) => `${eventKind} ${path}`).sort();

/** Puts a file in the place of another one, as editors save. */
function replace(path: string, text: string): void {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
}

describe('watching files and folders', () => {
  test('watches directories and globs while excluding node_modules/.git and suppressing own tool writes', () => {
    mkdirSync(join(ws, 'src'));
    mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
    const tsFile = join(ws, 'src', 'app.ts');
    writeFileSync(tsFile, 'export const v = 1;\n');
    writeFileSync(join(ws, 'src', 'readme.md'), '# docs\n');
    writeFileSync(join(ws, 'node_modules', 'pkg', 'index.ts'), 'export const nm = 1;\n');
    const reg = open();
    const w = reg.register({ workspaceRoot: ws, path: '.', kind: 'glob', globPattern: '**/*.ts', debounceMs: 0 });
    expect(w).toMatchObject({ kind: 'glob', state: 'running' });
    expect(reg.activeHandleCount()).toBe(2);
    expect(reg.describe(w.id)).toMatchObject({ files: 1, isReading: false, lookedThrough: 0, notWatched: [] });

    writeFileSync(tsFile, 'export const v = 2;\n');
    reg.noteOwnWrite(tsFile);
    expect(reg.poll()).toEqual([]);
    writeFileSync(join(ws, 'src', 'readme.md'), '# updated docs\n');
    writeFileSync(join(ws, 'node_modules', 'pkg', 'index.ts'), 'export const nm = 2;\n');
    expect(reg.poll()).toEqual([]);
    writeFileSync(tsFile, 'export const v = 3;\n');
    writeFileSync(join(ws, 'src', 'new.ts'), 'export const created = true;\n');
    expect(inShort(reg.poll())).toEqual(['created src/new.ts', 'modified src/app.ts']);

    expect(reg.pause(w.id)?.state).toBe('paused');
    expect(reg.activeHandleCount()).toBe(0);
    writeFileSync(tsFile, 'export const v = 4;\n');
    expect(reg.poll()).toEqual([]);
    expect(reg.resume(w.id)?.state).toBe('running');
    expect(reg.activeHandleCount()).toBe(2);
    expect(inShort(reg.poll())).toEqual(['modified src/app.ts']);
  });

  test('covers every file when the system has no room for a watch on every folder, and a file of any size', async () => {
    for (let i = 0; i < 130; i += 1) {
      mkdirSync(join(ws, `folder-${i}`));
      writeFileSync(join(ws, `folder-${i}`, 'note.txt'), `${i}\n`);
    }
    const large = join(ws, 'folder-129', 'large.bin');
    writeFileSync(large, 'v1');
    truncateSync(large, 20 * 1024 * 1024);
    mkdirSync(join(ws, 'small'));
    writeFileSync(join(ws, 'small', 'one.txt'), 'one\n');
    const told: WatcherChange[] = [];
    const reg = open({ maxWatchedPaths: 10, onChanges: (changes) => { told.push(...changes); } });
    const all = reg.register({ workspaceRoot: ws, path: '.', kind: 'directory', debounceMs: 60_000 });
    const small = reg.register({ workspaceRoot: ws, path: 'small', kind: 'directory', debounceMs: 60_000 });
    expect(all.state).toBe('running');
    const { files, lookedThrough = 0 } = reg.describe(all.id) ?? {};
    expect(files).toBe(132);
    expect(lookedThrough).toBeGreaterThan(0);
    // The large folder has not taken the room of the other watcher
    expect(reg.describe(small.id)?.lookedThrough).toBe(0);

    // In every folder, because the order in which the disk lists them says which ones are looked through
    for (let i = 0; i < 130; i += 1) writeFileSync(join(ws, `folder-${i}`, 'note.txt'), `${i} again\n`);
    writeFileSync(join(ws, 'small', 'one.txt'), 'one again\n');
    writeFileSync(large, 'v2');
    truncateSync(large, 20 * 1024 * 1024);
    await reg.lookAgain();
    await Promise.resolve();
    expect(told.length).toBeGreaterThanOrEqual(lookedThrough);
    expect(inShort([...told, ...await reg.pollAsync()])).toEqual([
      'modified folder-129/large.bin',
      ...Array.from({ length: 130 }, (_, i) => `modified folder-${i}/note.txt`),
      // Once by each of the two watchers
      'modified small/one.txt',
      'modified small/one.txt',
    ].sort());
  });

  test('names what it cannot watch', () => {
    mkdirSync(join(ws, 'locked'));
    writeFileSync(join(outside, 'secret.txt'), 'outside\n');
    symlinkSync(outside, join(ws, 'elsewhere'));
    symlinkSync(join(ws, 'nothing'), join(ws, 'dangling'));
    writeFileSync(join(ws, 'seen.txt'), 'seen\n');
    chmodSync(join(ws, 'locked'), 0o000);
    try {
      const reg = open();
      const w = reg.register({ workspaceRoot: ws, path: '.', kind: 'directory', debounceMs: 0 });
      expect(w.state).toBe('running');
      const { files, notWatched = [] } = reg.describe(w.id) ?? {};
      expect(files).toBe(1);
      // The administrator may read every folder
      const isRoot = process.getuid?.() === 0;
      expect(notWatched.map(({ path }) => path).sort()).toEqual([join(ws, 'elsewhere'), ...(isRoot ? [] : [join(ws, 'locked')])]);
      expect(notWatched.every(({ why }) => why !== '')).toBe(true);
    } finally {
      chmodSync(join(ws, 'locked'), 0o700);
    }
  });

  test('delivers live changes, goes on after an atomic rename, and suppresses own writes across overlapping watchers', async () => {
    const target = join(ws, 'config.json');
    writeFileSync(target, '{"v":1}\n');
    const { reg, next } = openLive();
    reg.register({ workspaceRoot: ws, path: 'config.json', kind: 'file', debounceMs: 0 });
    reg.register({ workspaceRoot: ws, path: '.', kind: 'glob', globPattern: '*.json', debounceMs: 0 });
    writeFileSync(target, '{"v":2}\n');
    reg.noteOwnWrite(target);
    expect(reg.poll()).toEqual([]);

    for (const text of ['{"v":3}\n', '{"v":4}\n', '{"v":5}\n']) {
      // Both watchers tell of each change, and the second one may do so late.
      const change = next('config.json', text);
      replace(target, text);
      expect((await change).eventKind).toBe('modified');
    }
  });

  test('tells of everything in a folder that appears or is removed, and lets go of it', async () => {
    mkdirSync(join(ws, 'watched'));
    const { reg, next, told } = openLive();
    reg.register({ workspaceRoot: ws, path: 'watched', kind: 'directory', debounceMs: 0 });
    mkdirSync(join(ws, 'made', 'deep'), { recursive: true });
    writeFileSync(join(ws, 'made', 'deep', 'one.txt'), 'one\n');
    const created = next('watched/made/deep/one.txt');
    renameSync(join(ws, 'made'), join(ws, 'watched', 'made'));
    expect((await created).eventKind).toBe('created');
    expect(reg.activeHandleCount()).toBe(3);
    const deleted = next('watched/made/deep/one.txt');
    rmSync(join(ws, 'watched', 'made'), { recursive: true });
    expect((await deleted).eventKind).toBe('deleted');
    expect(reg.activeHandleCount()).toBe(1);
    expect(told).toHaveLength(2);
  });

  test('refuses what leads out of the workspace, and never follows a link that comes later', async () => {
    const secret = join(outside, 'secret.txt');
    writeFileSync(secret, 'outside-secret');
    symlinkSync(secret, join(ws, 'escape.txt'));
    const { reg, next, told } = openLive();
    expect(() => reg.register({ workspaceRoot: ws, path: 'escape.txt' })).toThrow();
    expect(() => reg.register({ workspaceRoot: ws, path: '../outside.txt' })).toThrow();

    const live = join(ws, 'live.txt');
    writeFileSync(live, 'regular-v1\n');
    mkdirSync(join(ws, 'dir'));
    writeFileSync(join(ws, 'dir', 'tracked.txt'), 'tracked\n');
    writeFileSync(join(ws, 'dir', 'other.txt'), 'other\n');
    reg.register({ workspaceRoot: ws, path: 'live.txt', kind: 'file', debounceMs: 0 });
    reg.register({ workspaceRoot: ws, path: 'late.txt', kind: 'file', debounceMs: 0 });
    reg.register({ workspaceRoot: ws, path: 'dir', kind: 'directory', debounceMs: 0 });
    const handles = reg.activeHandleCount();

    // In place of a watched file, to a file outside and to one beside it
    for (const [path, target] of [['live.txt', secret], ['dir/tracked.txt', join(ws, 'dir', 'other.txt')]] as const) {
      const gone = next(path);
      symlinkSync(target, join(ws, '.link'));
      renameSync(join(ws, '.link'), join(ws, path));
      expect(await gone).toMatchObject({ eventKind: 'deleted', currentHash: null });
    }
    symlinkSync(secret, join(ws, 'late.txt'));
    symlinkSync(outside, join(ws, 'dir', 'elsewhere'));
    const drained = next('dir/last.txt');
    writeFileSync(join(ws, 'dir', 'last.txt'), 'last\n');
    await drained;
    writeFileSync(secret, 'mutated\n');
    expect(reg.poll()).toEqual([]);
    expect(told).toHaveLength(3);
    expect(reg.activeHandleCount()).toBe(handles);

    // A real file in the place of the link is watched again
    for (const path of ['live.txt', 'late.txt']) {
      const back = next(path);
      unlinkSync(join(ws, path));
      writeFileSync(join(ws, path), 'genuine\n');
      expect((await back).eventKind).toBe('created');
    }
  });

  test('goes on by itself when a missing folder appears, and keeps the reason until then', () => {
    const reg = open();
    const w = reg.register({ workspaceRoot: ws, path: 'later', label: 'Later', kind: 'directory', debounceMs: 0 });
    expect(w.state).toBe('degraded');
    expect(w.lastError).toBeTruthy();
    expect(db.query<{ last_error: string | null }, [string]>('SELECT last_error FROM mod_watchers WHERE id = ?').get(w.id)?.last_error).toBe(w.lastError ?? '');
    expect(reg.isWatcherDegradedOrUnwatched(w.id)).toBe(true);
    mkdirSync(join(ws, 'later'));
    writeFileSync(join(ws, 'later', 'hello.ts'), 'export const hi = 1;\n');
    expect(inShort(reg.poll())).toEqual(['created later/hello.ts']);
    expect(reg.get(w.id)).toMatchObject({ state: 'running' });
    expect(reg.get(w.id)?.lastError).toBeUndefined();
    expect(reg.isWatcherDegradedOrUnwatched(w.id)).toBe(false);
  });

  test('a file that GoodVibes removed itself is not told, and one made anew by somebody else is', async () => {
    const alias = join(top, 'alias');
    symlinkSync(ws, alias);
    const asked = join(ws, 'asked.txt');
    writeFileSync(asked, 'before\n');
    const quiet = open({ enableLiveWatch: false });
    const w = quiet.register({ workspaceRoot: ws, path: 'asked.txt', kind: 'file' });
    expect(w.lastHash).not.toBeNull();
    unlinkSync(asked);
    quiet.noteOwnWrite(join(alias, 'asked.txt'));
    expect(quiet.poll()).toEqual([]);
    expect(quiet.get(w.id)?.lastHash).toBeNull();
    writeFileSync(asked, 'after\n');
    expect(inShort(quiet.poll())).toEqual(['created asked.txt']);
    // A link to nowhere is not the state in which GoodVibes left it
    unlinkSync(asked);
    quiet.noteOwnWrite(asked);
    symlinkSync(join(ws, 'nowhere'), asked);
    expect(inShort(quiet.poll())).toEqual(['deleted asked.txt']);

    const live = join(ws, 'live.txt');
    writeFileSync(live, 'before\n');
    const { reg, next, told } = openLive();
    const l = reg.register({ workspaceRoot: ws, path: 'live.txt', kind: 'file', debounceMs: 0 });
    unlinkSync(live);
    reg.noteOwnWrite(join(alias, 'live.txt'));
    while (reg.get(l.id)?.lastHash !== null) await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(told).toEqual([]);
    const created = next('live.txt');
    writeFileSync(live, 'after\n');
    expect((await created).eventKind).toBe('created');
  });

  test('a pipe, a name that is too long and a folder it may not enter hold nothing up', () => {
    const reg = open({ enableLiveWatch: false });
    const mkfifo = Bun.which('mkfifo');
    if (mkfifo) {
      expect(Bun.spawnSync([mkfifo, join(ws, 'event.fifo')]).exitCode).toBe(0);
      expect(reg.register({ workspaceRoot: ws, path: 'event.fifo', kind: 'file' }).lastHash).toBeNull();
      expect(reg.poll()).toEqual([]);
    }
    expect(() => reg.noteOwnWrite(join(ws, 'x'.repeat(500)))).not.toThrow();
    const locked = join(ws, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      expect(() => reg.noteOwnWrite(join(locked, 'hidden.txt'))).not.toThrow();
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});

describe('the watchers as a module', () => {
  type Setup = Parameters<ReturnType<typeof createWatchersModule>['setup']>[0];
  const publishEvent = ((event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event })) as Setup['publishEvent'];

  test('regression: loadFromDb orders same-ms watchers deterministically newest-first by rowid DESC', () => {
    const reg1 = open({ enableLiveWatch: false });
    const w1 = reg1.register({ workspaceRoot: ws, path: 'one.txt', kind: 'file' });
    const w2 = reg1.register({ workspaceRoot: ws, path: 'two.txt', kind: 'file' });
    reg1.clear();
    db.query('UPDATE mod_watchers SET updated_at = ? WHERE id IN (?, ?)').run(1_700_000_000_000, w1.id, w2.id);
    expect(open({ enableLiveWatch: false }).list().map((w) => w.id)).toEqual([w2.id, w1.id]);
  });

  test('regression: clear() prevents SQLite resurrection, and createWatchersModule clears poller & preserves injected registry', async () => {
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    try {
      const reg = open();
      const rec = reg.register({ workspaceRoot: ws, path: 'target.txt', kind: 'file' });
      reg.clear();
      expect(reg.list()).toEqual([]);
      expect(reg.get(rec.id)).toBeUndefined();
      expect(reg.pause(rec.id)).toBeUndefined();
      expect(reg.resume(rec.id)).toBeUndefined();
      expect(reg.poll()).toEqual([]);
      expect(reg.remove(rec.id)).toBe(false);
      expect(() => reg.register({ workspaceRoot: ws, path: 'another.txt', kind: 'file' })).toThrow(/closed/i);
      expect(open({ enableLiveWatch: false }).get(rec.id)?.id).toBe(rec.id);

      // createWatchersModule: re-setup clears prior poller interval, guards stale/post-dispose callbacks,
      // and preserves injected registry vs recreating DB-backed registry on re-setup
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

      const watchedFile = join(ws, 'tracked.txt');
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
      const fakeCtx: Setup = { registerRpc: () => {}, publishEvent };

      modDb.setup(fakeCtx);
      expect(capturedIntervals).toHaveLength(1);
      // Calling setup() again without dispose() MUST clear interval #1 (no leak!)
      modDb.setup(fakeCtx);
      expect(capturedIntervals).toHaveLength(2);
      expect(clearedIds).toContain(1);

      const activeReg = readyRegs[readyRegs.length - 1]!;
      activeReg.register({ workspaceRoot: ws, path: 'tracked.txt', kind: 'file' });
      writeFileSync(watchedFile, 'v2\n');

      // Invoking stale gen-1 callback MUST be a no-op!
      await capturedIntervals[0]!.fn();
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
      const injected = open({ enableLiveWatch: false });
      const injectedReady: Array<WatcherRegistry | null> = [];
      const modInjected = createWatchersModule(injected, {
        onReady: (r) => injectedReady.push(r),
      });
      modInjected.setup(fakeCtx);
      modInjected.dispose?.();
      modInjected.setup(fakeCtx);
      expect(injectedReady).toEqual([injected, null, injected]);
      modInjected.dispose?.();
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  test('regression: every RPC is guarded with disposed + generation assertActive()', async () => {
    writeFileSync(join(ws, 'file.txt'), 'v1\n');
    const mod = createWatchersModule(db, { enableLiveWatch: false });
    const mount = (): Map<string, (p: unknown) => Promise<unknown>> => {
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        publishEvent,
      });
      return rpcs;
    };
    const watched = { workspaceRoot: ws, path: 'file.txt', kind: 'file' };
    const gen1 = mount();
    const { id } = (await gen1.get('watchers.register')!(watched)) as { id: string };
    mod.dispose?.();
    const refuseAll = async (): Promise<void> => {
      for (const [method, call] of gen1) await expect(call(method === 'watchers.register' ? watched : { id })).rejects.toThrow(/switched off/);
    };
    await refuseAll();

    // Re-setup creates gen-2: gen-2 works, stale gen-1 RPCs STILL reject with /disposed/i!
    const listed = (await mount().get('watchers.list')!({})) as { watchers: Array<{ id: string }> };
    expect(listed.watchers.some((w) => w.id === id)).toBe(true);
    await refuseAll();
    mod.dispose?.();
  });

  test('changes are told to everybody who wants them, also without mod-triggers', async () => {
    writeFileSync(join(ws, 'live.txt'), 'v1\n');
    const observedOnChange: WatcherChange[] = [];
    const observedBusEvents: WatcherChangeEvent[] = [];
    const observedSubscribed: WatcherChangeEvent[] = [];
    const publishedSessionEvents: unknown[] = [];
    let readyReg: WatcherRegistry | null = null;
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    const modNoTriggers = createWatchersModule(db, {
      enableLiveWatch: false,
      onChange: (ch) => { observedOnChange.push(ch); },
      publishWatcherEvent: (ev) => { observedBusEvents.push(ev); },
      mapToSessionEvent: (ev) => ({ type: 'fleet.removed', nodeId: `watcher:${ev.changes[0]?.path ?? 'none'}` }),
      onReady: (r) => { readyReg = r; },
    });
    modNoTriggers.setup({
      registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
      publishEvent: (event) => {
        publishedSessionEvents.push(event);
        return publishEvent(event);
      },
    });
    const unsub = readyReg!.subscribe((ev) => { observedSubscribed.push(ev); });
    await rpcs.get('watchers.register')!({ workspaceRoot: ws, path: 'live.txt', kind: 'file' });
    writeFileSync(join(ws, 'live.txt'), 'v2\n');
    expect(await rpcs.get('watchers.poll')!({})).toMatchObject({ changes: [{ path: 'live.txt' }], total: 1 });
    expect(await rpcs.get('watchers.list')!({})).toMatchObject({ recentChanges: [{ path: 'live.txt', eventKind: 'modified' }] });
    expect(observedOnChange).toHaveLength(1);
    expect(observedBusEvents.map(({ type }) => type)).toEqual(['watcher.changed']);
    expect(observedSubscribed).toHaveLength(1);
    expect(publishedSessionEvents).toEqual([{ type: 'fleet.removed', nodeId: 'watcher:live.txt' }]);
    unsub();
    modNoTriggers.dispose?.();
  });
});
