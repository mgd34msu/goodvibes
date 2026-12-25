import { describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCommand, type CommandRunner } from '@goodvibes/driver-core';
import { BootRollbackCoordinator } from './boot-rollback.ts';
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

const versionIn = (root: string): string => (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
const webAppIn = (root: string): string => readFileSync(join(root, 'apps/web/dist/index.html'), 'utf8');
/** The package of a version says its version. */
const packageIn = (root: string, version: string): string => readFileSync(join(root, `node_modules/.bun/page@${version}/index.js`), 'utf8');

/**
 * Git runs. Bun would need the network: its stand-in builds a web app and installs a package that say their version.
 * The service starts unless `root` has the version that is `broken`.
 */
function machine(root: string, { broken, beforeEach = () => {} }: { readonly broken?: string | undefined; readonly beforeEach?: () => void } = {}): CommandRunner {
  const done = { exitCode: 0, stdout: '', stderr: '' };
  return async (argv, options) => {
    beforeEach();
    const { cwd = '' } = options;
    if (argv[0] === 'sync') return done;
    if (argv[0] === 'start') return versionIn(root) === broken ? { exitCode: 1, stdout: '', stderr: 'error: it is broken\n' } : done;
    if (argv[0] !== process.execPath) return runCommand(argv, options);
    if (argv[2] === 'build:web') write(cwd, 'apps/web/dist/index.html', readFileSync(join(cwd, 'page.txt'), 'utf8'));
    if (argv[1] === 'install') {
      const folder = join(cwd, `node_modules/.bun/page@${versionIn(cwd)}`);
      // As Bun does: what is there is taken for whole.
      if (!existsSync(folder)) {
        mkdirSync(folder, { recursive: true });
        beforeEach();
        writeFileSync(join(folder, 'index.js'), versionIn(cwd));
      }
    }
    return done;
  };
}

/** A server with an old and a new version, and a checkout of the old one with its packages and its web app. */
async function oldCheckout(): Promise<{ readonly root: string; readonly dataDir: string; readonly receipts: BootRollbackCoordinator }> {
  const dir = mkdtempSync(join(tmpdir(), 'gv-checkout-'));
  const server = join(dir, 'server');
  const root = join(dir, 'checkout');
  write(server, 'package.json', '{"version":"1.0.0"}');
  write(server, 'page.txt', '1.0.0');
  write(server, 'gone/page.txt', '1.0.0');
  write(server, '.gitignore', 'dist/\n/.tmp/\nnode_modules/\n*.secret\n');
  await git(server, 'init', '-q', '-b', 'main');
  await git(server, 'add', '-A');
  await git(server, 'commit', '-qm', 'old');
  await git(dir, 'clone', '-q', server, root);
  write(root, 'apps/web/dist/index.html', '1.0.0');
  write(root, 'node_modules/.bun/page@1.0.0/index.js', '1.0.0');
  write(server, 'package.json', '{"version":"1.1.0"}');
  write(server, 'page.txt', '1.1.0');
  await git(server, 'rm', '-q', 'gone/page.txt');
  write(server, 'notes/new.secret', 'from the server');
  await git(server, 'add', '-A', '-f');
  await git(server, 'commit', '-qm', 'new');
  const dataDir = join(dir, 'data');
  return { root, dataDir, receipts: new BootRollbackCoordinator({ dataDir, currentVersion: '1.0.0' }) };
}

/** Changes the checkout as the service does. */
async function change(root: string, run: CommandRunner, dataDir: string, receipts: BootRollbackCoordinator): Promise<CheckoutUpdate> {
  const update = new CheckoutUpdate({ root, startCommand: ['start'] }, run);
  const { installed, newest } = await update.look();
  await update.prepare(newest, new AbortController().signal);
  await update.change({ old: installed, newest, dataDir, modulesBefore: [] }, receipts);
  return update;
}

describe('updating a Git checkout', () => {
  test('refuses while the checkout holds work of the user, also in a file Git ignores', async () => {
    const { root } = await oldCheckout();
    const update = new CheckoutUpdate({ root, startCommand: [] }, machine(root));
    const { installed, newest, isNewer } = await update.look();
    expect([installed.label, newest.label, isNewer]).toEqual([`1.0.0 (${installed.commit.slice(0, 7)})`, `1.1.0 (${newest.commit.slice(0, 7)})`, true]);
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

  test('is whole, of the one version or the other, wherever the update is cut off', async () => {
    for (const [broken, left] of [[undefined, '1.1.0'], ['1.1.0', '1.0.0']] as const) {
      const { root, dataDir, receipts } = await oldCheckout();
      const cuts: string[] = [];
      const update = await change(root, machine(root, {
        broken,
        beforeEach: () => {
          if (!existsSync(join(root, '.tmp/goodvibes-update/update.json'))) return;
          // What is on the disk when the power goes, with what Git leaves behind.
          const cut = `${root}-cut-${cuts.length}`;
          cpSync(root, cut, { recursive: true });
          for (const name of ['index.lock', 'refs/heads/main.lock']) write(cut, `.git/${name}`, '');
          if (cuts.length % 2 === 0) write(cut, '.git/index', '');
          cuts.push(cut);
        },
      }), dataDir, receipts);
      expect(cuts.length).toBeGreaterThan(10);
      await update.settle(dataDir);
      for (const at of [root, ...cuts]) {
        const next = new CheckoutUpdate({ root: at, startCommand: [] }, machine(at, { broken }));
        await next.finish();
        await next.settle(dataDir);
        expect({
          at,
          files: [versionIn(at), webAppIn(at), packageIn(at, left)],
          differing: await git(at, 'status', '--porcelain'),
          leftOver: [existsSync(join(at, '.tmp/goodvibes-update')), existsSync(join(at, 'gone')) === (left === '1.1.0')],
        }).toEqual({ at, files: [left, left, left], differing: '', leftOver: [false, false] });
      }
      expect(receipts.getReceipts().at(-1)?.message).toMatch(broken ? /^The update to 1\.1\.0 \(\w+\) failed: .*it is broken\. 1\.0\.0 \(\w+\) is back\.$/ : /^Updated from 1\.0\.0 \(\w+\) to 1\.1\.0 \(\w+\)\.$/);
    }
  });

  test('goes back from a version that crashes again and again, and does not install it again', async () => {
    const { root, dataDir, receipts } = await oldCheckout();
    const update = await change(root, machine(root), dataDir, receipts);
    const crashing = new BootRollbackCoordinator({ dataDir, currentVersion: '1.1.0' });
    for (let start = 1; start <= 3; start += 1) {
      expect(await update.goBackFromCrashes(dataDir, crashing)).toBeUndefined();
      crashing.recordBootAttempt();
    }
    write(root, 'page.txt', 'mine');
    const undone = await update.goBackFromCrashes(dataDir, crashing);
    expect(undone?.receipt.message).toMatch(/^1\.1\.0 \(\w+\) crashed 3 times in a row after its start\. 1\.0\.0 \(\w+\) is back\. What was done since the update is still there\. What you had changed is in page\.txt\.yours\.$/);
    expect([versionIn(root), webAppIn(root), packageIn(root, '1.0.0'), readFileSync(join(root, 'page.txt.yours'), 'utf8')]).toEqual(['1.0.0', '1.0.0', '1.0.0', 'mine']);
    expect(receipts.getRejectedVersion()).toBe(undone?.rejectedVersion ?? '');
  });
});
