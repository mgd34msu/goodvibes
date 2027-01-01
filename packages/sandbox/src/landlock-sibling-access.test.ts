import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLandlockWrappedCommand, detectLandlockBackend } from './index.ts';
import { StandInFolders } from './new-file-staging.ts';

// GoodVibes opens and moves files for the command here, and must never do that with the closed one.
test('where Landlock is alone, a command works directly beside a protected file and never gets at that one', async () => {
  const landlock = detectLandlockBackend();
  if (landlock === null) return;
  const before = process.env['KUBECONFIG'];
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-beside-')));
  const [project, tmp] = [join(home, 'project'), join(home, 'tmp')];
  const kube = join(project, 'kube.yaml');
  const folders = StandInFolders.open(home, []);
  try {
    for (const folder of [project, tmp]) mkdirSync(folder);
    writeFileSync(kube, 'closed');
    writeFileSync(join(project, 'a.txt'), 'old\n');
    process.env['KUBECONFIG'] = kube;
    const command = buildLandlockWrappedCommand(['/bin/sh', '-c', [
      'cat a.txt; echo new > b.txt; mv b.txt c.txt; cat c.txt; rm a.txt',
      'cat kube.yaml; ln kube.yaml one; cat one; mv kube.yaml two; cat two; ln -s kube.yaml three; cat three; mkdir in; ln -s .. in/up; cat in/up/kube.yaml',
      'echo changed > kube.yaml; echo changed > three; mv c.txt kube.yaml; rm -f kube.yaml; ls',
    ].join('\n')], {
      launcherPath: landlock.launcherPath,
      abiVersion: landlock.abiVersion,
      cwd: project,
      homeDir: home,
      privateTmpDir: tmp,
      beside: (rights) => folders?.helpBesideClosed(home, rights, new Set(), []) ?? null,
    });
    const started = Bun.spawn(command, { cwd: project, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, LC_ALL: 'C' } });
    expect(await new Response(started.stdout).text()).toBe('old\nnew\nc.txt\nin\nkube.yaml\nthree\n');
    expect(readFileSync(kube, 'utf8')).toBe('closed');
    expect(statSync(kube).nlink).toBe(1);
    expect(existsSync(join(project, 'a.txt'))).toBe(false);
  } finally {
    folders?.finish();
    if (before === undefined) delete process.env['KUBECONFIG'];
    else process.env['KUBECONFIG'] = before;
    rmSync(home, { recursive: true, force: true });
  }
});
