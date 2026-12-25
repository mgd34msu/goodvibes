import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { CommandRunner } from '@goodvibes/driver-core';
import { claudeUpdateWay } from './updates.ts';

const PACKAGE = '@anthropic-ai/claude-code';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'gv-claude-updates-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let homes = 0;

/** A machine with these files, links and package managers. */
function machine(input: {
  readonly files?: Readonly<Record<string, string>>;
  readonly links?: Readonly<Record<string, string>>;
  /** What each command prints; what is not named here fails. */
  readonly answers?: Readonly<Record<string, string>>;
}) {
  homes += 1;
  const home = join(root, `home-${homes}`);
  const tools = join(home, 'tools');
  const file = (path: string, text: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    chmodSync(path, 0o755);
  };
  mkdirSync(tools, { recursive: true });
  for (const name of ['mise', 'npm', 'pnpm', 'bun', 'brew']) file(join(tools, name), 'a tool');
  for (const [path, text] of Object.entries(input.files ?? {})) file(join(home, path), text);
  for (const [path, target] of Object.entries(input.links ?? {})) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    symlinkSync(join(home, target), join(home, path));
  }
  const run: CommandRunner = async ([program = '', ...args]) => {
    const stdout = input.answers?.[[basename(program), ...args].join(' ').replaceAll(home, '~')]?.replaceAll('~', home);
    return { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? '', stderr: '' };
  };
  return {
    home,
    way: (path: string) => claudeUpdateWay(join(home, path), {
      env: { HOME: home, PATH: `${join(home, 'front')}:${tools}:${join(home, '.local', 'bin')}` },
      run,
      fetch: (async (url: string) => new Response(url.endsWith('/stable') ? '2.1.7\n' : '2.2.0\n')) as typeof fetch,
    }),
  };
}

describe('how an installed Claude Code is updated', () => {
  test("its own installer's copy updates itself, on the channel the user follows", async () => {
    const { home, way } = machine({
      files: { '.local/share/claude/versions/2.1.0': 'claude', '.claude/settings.json': '{ "autoUpdatesChannel": "stable" }' },
      links: { '.local/bin/claude': '.local/share/claude/versions/2.1.0' },
    });
    const found = await way('.local/bin/claude');
    expect(found?.argv).toEqual([join(home, '.local/bin/claude'), 'update']);
    expect(await found?.newest?.()).toBe('2.1.7');
  });

  test('a copy of a package manager is updated by that package manager', async () => {
    const installed = `lib/node_modules/${PACKAGE}/cli.js`;
    const npm = machine({
      files: { [`node/${installed}`]: 'claude' },
      links: { 'node/bin/claude': `node/${installed}` },
      answers: {
        [`npm outdated -g --prefix ~/node --json ${PACKAGE}`]: '{}',
        [`npm ls -g --prefix ~/node --json --depth=0 ${PACKAGE}`]: JSON.stringify({ name: 'lib', dependencies: { [PACKAGE]: { version: '2.1.0' } } }),
        [`npm view --global --json ${PACKAGE}@latest version`]: '"2.2.0"',
      },
    });
    const npmWay = await npm.way('node/bin/claude');
    expect(npmWay?.argv).toEqual([
      'npm', 'install', '-g', '--prefix', join(npm.home, 'node'), `--allow-scripts=${PACKAGE}`, `${PACKAGE}@latest`,
    ]);
    // The user can have told npm to wait some days with a new release: then npm names none.
    expect(await npmWay?.newest?.()).toBe('2.1.0');

    const bun = machine({ files: { '.bun/bin/claude': 'claude' } });
    const bunWay = await bun.way('.bun/bin/claude');
    expect(bunWay?.argv).toEqual(['bun', 'i', '-g', `${PACKAGE}@latest`]);
    expect(bunWay?.env).toEqual({ BUN_INSTALL: join(bun.home, '.bun') });

    const pnpm = machine({
      files: { '.local/share/pnpm/claude': 'claude' },
      answers: { 'pnpm --version': '10.12.1', [`pnpm outdated -g --format json ${PACKAGE}`]: JSON.stringify({ [PACKAGE]: { latest: '2.1.9' } }) },
    });
    const pnpmWay = await pnpm.way('.local/share/pnpm/claude');
    expect(pnpmWay?.argv).toEqual(['pnpm', 'add', '-g', `--allow-build=${PACKAGE}`, `${PACKAGE}@latest`]);
    expect(await pnpmWay?.newest?.()).toBe('2.1.9');
    expect(pnpmWay?.argv.at(-1)).toBe(`${PACKAGE}@2.1.9`);

    const brew = {
      files: { 'brew/Caskroom/claude-code@latest/2.1.0/claude': 'claude' },
      links: { 'brew/bin/claude': 'brew/Caskroom/claude-code@latest/2.1.0/claude' },
    };
    const own = await machine({ ...brew, answers: { 'brew --prefix': '~/brew\n' } }).way('brew/bin/claude');
    expect([own?.argv.join(' '), own?.runsHere]).toEqual(['brew upgrade --cask claude-code@latest', true]);
    const other = await machine({ ...brew, answers: { 'brew --prefix': '/somewhere/else\n' } }).way('brew/bin/claude');
    expect(other?.runsHere).toBe(false);
  });

  test('mise updates a copy that follows the newest version, and leaves a pinned one alone', async () => {
    const copy = (requested: string): string => JSON.stringify({
      claude: [{ version: '2.1.0', requested_version: requested, install_path: '~/.local/share/mise/installs/claude/2.1.0', active: true }],
    });
    const mise = (requested: string) => machine({
      files: { '.local/share/mise/installs/claude/2.1.0/claude': 'claude' },
      links: { '.local/share/mise/shims/claude': 'tools/mise' },
      answers: {
        'mise which claude': '~/.local/share/mise/installs/claude/2.1.0/claude\n',
        'mise ls --json --installed': copy(requested),
        'mise latest claude': '2.1.8\n',
      },
    }).way('.local/share/mise/shims/claude');
    const followed = await mise('latest');
    expect(followed?.argv).toEqual(['mise', 'upgrade', 'claude']);
    expect(await followed?.newest?.()).toBe('2.1.8');
    expect(await mise('2.1.0')).toBeUndefined();
  });

  test("a wrapper of the user's own is left alone, and one that only starts the next `claude` is looked behind", async () => {
    expect(await machine({ files: { '.local/bin/claude': '#!/bin/sh\nexec something\n' } }).way('.local/bin/claude')).toBeUndefined();
    const { home, way } = machine({
      files: { '.local/share/claude/versions/2.1.0': 'claude', 'omarchy/agent-accounts/bin/claude': '#!/bin/sh\n' },
      links: { '.local/bin/claude': '.local/share/claude/versions/2.1.0' },
    });
    expect((await way('omarchy/agent-accounts/bin/claude'))?.argv).toEqual([join(home, '.local/bin/claude'), 'update']);
  });
});
