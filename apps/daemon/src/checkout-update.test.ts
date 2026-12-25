import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCommand, type CommandRunner } from '@goodvibes/driver-core';
import { CheckoutUpdate } from './checkout-update.ts';

function env(): Record<string, string> {
  const own = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])));
  for (const who of ['AUTHOR', 'COMMITTER']) Object.assign(own, { [`GIT_${who}_NAME`]: 'Tester', [`GIT_${who}_EMAIL`]: 'tester@example.com' });
  return own;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await runCommand(['git', ...args], { cwd, env: env() });
  if (exitCode !== 0) throw new Error(stderr);
  return stdout.trim();
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** Git runs; Bun, which would need the network, builds a web app that names the commit it is built from. */
const withoutBun: CommandRunner = async (argv, options) => {
  if (argv[0] !== process.execPath) return runCommand(argv, options);
  const { cwd = '' } = options;
  if (argv[2] === 'build:web') write(cwd, 'apps/web/dist/index.html', readFileSync(join(cwd, 'page.txt'), 'utf8'));
  return { exitCode: 0, stdout: '', stderr: '' };
};

/** A server with an old and a new version, and a checkout of the old one with its web app. */
async function oldCheckout(): Promise<{ readonly root: string; readonly update: CheckoutUpdate }> {
  const dir = mkdtempSync(join(tmpdir(), 'gv-checkout-'));
  const server = join(dir, 'server');
  const root = join(dir, 'checkout');
  write(server, 'package.json', '{"version":"1.0.0"}');
  write(server, 'page.txt', 'old page');
  write(server, '.gitignore', 'dist/\n/.tmp/\n*.secret\n');
  await git(server, 'init', '-q', '-b', 'main');
  await git(server, 'add', '-A');
  await git(server, 'commit', '-qm', 'old');
  await git(dir, 'clone', '-q', server, root);
  write(root, 'apps/web/dist/index.html', 'old page');
  write(server, 'package.json', '{"version":"1.1.0"}');
  write(server, 'page.txt', 'new page');
  write(server, 'notes/new.secret', 'from the server');
  await git(server, 'add', '-A', '-f');
  await git(server, 'commit', '-qm', 'new');
  return { root, update: new CheckoutUpdate({ root, startCommand: [] }, withoutBun) };
}

describe('updating a Git checkout', () => {
  test('refuses while the checkout holds work of the user, also in a file Git ignores', async () => {
    const { root, update } = await oldCheckout();
    const { newest } = await update.look();
    write(root, 'page.txt', 'mine');
    await expect(update.expectUntouched(newest)).rejects.toThrow('page.txt');
    await git(root, 'checkout', '-q', 'page.txt');
    write(root, 'notes/new.secret', 'mine');
    await expect(update.expectUntouched(newest)).rejects.toThrow('notes/new.secret');
    write(root, 'other.txt', 'mine');
    await git(root, 'add', 'other.txt');
    await git(root, 'commit', '-qm', 'mine');
    await expect(update.look()).rejects.toThrow('a commit of its own');
  });

  test('moves the commit and the web app forward and back together', async () => {
    const { root, update } = await oldCheckout();
    const page = (): string => readFileSync(join(root, 'apps/web/dist/index.html'), 'utf8');
    const { installed, newest, isNewer } = await update.look();
    expect([installed.label, newest.label, isNewer]).toEqual([`1.0.0 (${installed.commit.slice(0, 7)})`, `1.1.0 (${newest.commit.slice(0, 7)})`, true]);
    await update.expectUntouched(newest);
    await update.prepare(newest, new AbortController().signal);
    expect([await git(root, 'rev-parse', 'HEAD'), page()]).toEqual([installed.commit, 'old page']);
    await update.moveTo(newest);
    expect([await git(root, 'rev-parse', 'HEAD'), page()]).toEqual([newest.commit, 'new page']);
    await update.goBackTo(installed);
    expect([await git(root, 'rev-parse', 'HEAD'), page()]).toEqual([installed.commit, 'old page']);
    update.cleanUp();
    expect([existsSync(join(root, '.tmp/goodvibes-update')), await git(root, 'status', '--porcelain')]).toEqual([false, '']);
  });
});
