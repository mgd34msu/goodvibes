import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareCodexHome } from './account-home.ts';

describe('a Codex account that shares the conversations of another one', () => {
  let root: string;
  let shared: string;
  let folder: string;
  const prepare = () => prepareCodexHome({ folder, shared }, {});

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'codex-home-'));
    shared = join(root, 'shared');
    folder = join(root, 'account');
    mkdirSync(join(shared, 'sessions'), { recursive: true });
    writeFileSync(join(shared, 'auth.json'), 'sign-in of the first account');
    writeFileSync(join(shared, 'config.toml'), 'model = "a"');
    writeFileSync(join(shared, 'models_cache.json'), '{}');
    writeFileSync(join(shared, 'state_5.sqlite'), '');
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  test('sees the conversations and settings, and never the sign-in of the first account', async () => {
    const first = await prepare();
    expect(first.warnings).toEqual([]);
    expect(first.variables).toEqual({ CODEX_HOME: folder, CODEX_SQLITE_HOME: shared });
    expect(readlinkSync(join(folder, 'sessions'))).toBe(join(shared, 'sessions'));
    expect(readlinkSync(join(folder, 'config.toml'))).toBe(join(shared, 'config.toml'));
    for (const own of ['auth.json', 'models_cache.json', 'state_5.sqlite']) expect(existsSync(join(folder, own))).toBe(false);

    // What a newer Codex puts there later is shared from the next start on, and a wrong link is made right.
    writeFileSync(join(shared, 'history.jsonl'), 'line');
    writeFileSync(join(folder, 'auth.json'), 'sign-in of the second account');
    rmSync(join(folder, 'sessions'));
    symlinkSync(root, join(folder, 'sessions'));
    expect((await prepare()).warnings).toEqual([]);
    expect(readFileSync(join(folder, 'history.jsonl'), 'utf8')).toBe('line');
    expect(readlinkSync(join(folder, 'sessions'))).toBe(join(shared, 'sessions'));
    expect(readFileSync(join(folder, 'auth.json'), 'utf8')).toBe('sign-in of the second account');
    expect(readFileSync(join(shared, 'auth.json'), 'utf8')).toBe('sign-in of the first account');
  });

  test('refuses to start with a link to the sign-in of another account', async () => {
    mkdirSync(folder);
    symlinkSync(join(shared, 'auth.json'), join(folder, 'auth.json'));
    await expect(prepare()).rejects.toThrow(/would use the sign-in of another one/);
  });

  test('keeps a file it does not know, and brings settings saved over the link back', async () => {
    writeFileSync(join(shared, 'AGENTS.md'), 'shared');
    mkdirSync(folder);
    writeFileSync(join(folder, 'AGENTS.md'), 'own');
    writeFileSync(join(folder, 'config.toml'), 'model = "b"');
    utimesSync(join(shared, 'config.toml'), 1, 1);
    const { warnings } = await prepare();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(join(folder, 'AGENTS.md'));
    expect([readFileSync(join(folder, 'AGENTS.md'), 'utf8'), readFileSync(join(shared, 'AGENTS.md'), 'utf8')]).toEqual(['own', 'shared']);
    expect(readFileSync(join(shared, 'config.toml'), 'utf8')).toBe('model = "b"');
    expect(lstatSync(join(folder, 'config.toml')).isSymbolicLink()).toBe(true);
  });

  test('leaves the locks of a Codex that is writing alone', async () => {
    mkdirSync(join(folder, 'thread-writer-locks'), { recursive: true });
    writeFileSync(join(folder, 'thread-writer-locks', 'thread.lock'), '');
    expect((await prepare()).warnings).toHaveLength(1);
    expect(existsSync(join(folder, 'thread-writer-locks', 'thread.lock'))).toBe(true);
    rmSync(join(folder, 'thread-writer-locks', 'thread.lock'));
    expect((await prepare()).warnings).toEqual([]);
    expect(lstatSync(join(folder, 'thread-writer-locks')).isSymbolicLink()).toBe(true);
  });
});
