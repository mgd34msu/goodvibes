import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ForgeRepository } from '@goodvibes/contracts';
import { findRepository, readProjectRemotes, type ForgeAddresses } from './forge-repositories.ts';

const SET_UP: ForgeAddresses = {
  gitlab: 'https://git.example.com:8443/gitlab/api/v4',
  forgejo: 'http://127.0.0.1:3000/api/v1',
  'azure-devops': 'https://tfs.example.com/tfs',
};

const github = (owner: string, repo: string): ForgeRepository => ({ forge: 'github', server: 'https://github.com', isSetUp: true, owner, repo });
const azure = (organization: string, project: string, repository: string): ForgeRepository =>
  ({ forge: 'azure-devops', server: 'https://dev.azure.com', isSetUp: true, organization, project, repository });

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function git(folder: string, ...args: string[]): void {
  const { exitCode, stderr } = Bun.spawnSync(['git', ...args], { cwd: folder });
  if (exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${stderr.toString()}`);
}

function createRepository(): string {
  const folder = mkdtempSync(join(tmpdir(), 'gv-remotes-'));
  folders.push(folder);
  git(folder, 'init', '-q', '-b', 'main');
  git(folder, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
  return folder;
}

describe('the repository that an address leads to', () => {
  test('the addresses of each forge give the names that its calls take', () => {
    const expected: readonly (readonly [string, ForgeRepository])[] = [
      ['https://github.com/acme/app.git', github('acme', 'app')],
      ['https://github.com/acme/app/', github('acme', 'app')],
      ['http://GITHUB.COM/Acme/App.git', github('Acme', 'App')],
      ['git@github.com:acme/app.git', github('acme', 'app')],
      ['ssh://git@github.com/acme/app', github('acme', 'app')],
      ['ssh://git@ssh.github.com:443/acme/app.git', github('acme', 'app')],
      ['https://github.example.com/acme/app', { ...github('acme', 'app'), server: 'https://github.example.com', isSetUp: false }],
      ['git@gitlab.com:group/inner/app.git', { forge: 'gitlab', server: 'https://gitlab.com', isSetUp: true, projectPath: 'group/inner/app' }],
      ['https://codeberg.org/acme/app.git', { forge: 'forgejo', server: 'https://codeberg.org', isSetUp: false, owner: 'acme', repo: 'app' }],
      ['https://me@bitbucket.org/space/app.git', { forge: 'bitbucket', server: 'https://bitbucket.org', isSetUp: true, workspace: 'space', repoSlug: 'app' }],
      ['ssh://git@bitbucket.example.com:7999/key/app.git', { forge: 'bitbucket', server: 'https://bitbucket.example.com', isSetUp: false, workspace: 'key', repoSlug: 'app' }],
      ['https://org@dev.azure.com/org/My%20project/_git/app', azure('org', 'My project', 'app')],
      ['git@ssh.dev.azure.com:v3/org/project/app', azure('org', 'project', 'app')],
      ['https://org.visualstudio.com/DefaultCollection/project/_git/app', azure('org', 'project', 'app')],
      ['org@vs-ssh.visualstudio.com:v3/org/project/app', azure('org', 'project', 'app')],
      ['https://dev.azure.com/org/_git/app', azure('org', 'app', 'app')],
    ];
    expect(expected.map(([address]) => findRepository(address))).toEqual(expected.map(([, repository]) => repository));
  });

  test('an address of ones own counts for the forge it is set up for, with its port and its folder', () => {
    const gitlab: ForgeRepository = { forge: 'gitlab', server: 'https://git.example.com:8443/gitlab', isSetUp: true, projectPath: 'group/inner/app' };
    expect(findRepository('https://git.example.com:8443/gitlab/group/inner/app.git', SET_UP)).toEqual(gitlab);
    expect(findRepository('ssh://git@git.example.com:2222/group/inner/app.git', SET_UP)).toEqual(gitlab);
    expect(findRepository('http://127.0.0.1:3000/acme/app', SET_UP)).toEqual({ forge: 'forgejo', server: 'http://127.0.0.1:3000', isSetUp: true, owner: 'acme', repo: 'app' });
    expect(findRepository('https://tfs.example.com/tfs/Main/project/_git/app', SET_UP)).toEqual({
      forge: 'azure-devops', server: 'https://tfs.example.com/tfs', isSetUp: true, organization: 'Main', project: 'project', repository: 'app',
    });
    const own: ForgeAddresses = { bitbucket: 'https://git.example.com/tools/rest/api/1.0/' };
    const ofUser: ForgeRepository = { forge: 'bitbucket', server: 'https://git.example.com/tools', isSetUp: true, workspace: '~me', repoSlug: 'app' };
    expect(findRepository('https://git.example.com/tools/scm/~me/app.git', own)).toEqual(ofUser);
    expect(findRepository('ssh://git@git.example.com:7999/~me/app.git', own)).toEqual(ofUser);
    // One forge in a folder of another one, which only SSH doesn't say
    const both: ForgeAddresses = { gitlab: 'http://127.0.0.1:3000/lab', forgejo: 'http://127.0.0.1:3000' };
    expect(findRepository('http://127.0.0.1:3000/lab/group/app', both)?.forge).toBe('gitlab');
    expect(findRepository('http://127.0.0.1:3000/acme/app', both)?.forge).toBe('forgejo');
    expect(findRepository('git@127.0.0.1:acme/app', both)).toBeUndefined();
    // The key that is set up is for the own server, not for this one.
    expect(findRepository('https://gitlab.com/group/app', SET_UP)).toEqual({ forge: 'gitlab', server: 'https://gitlab.com', isSetUp: false, projectPath: 'group/app' });
    expect(findRepository('https://git.example.com/group/app', SET_UP)).toBeUndefined();
    expect(findRepository('http://127.0.0.1:4000/acme/app', SET_UP)).toBeUndefined();
  });

  test('what only looks like an address of a forge leads nowhere', () => {
    const misleading = [
      'https://evil.example/@github.com/owner/repo', 'https://evil.example?@github.com/owner/repo', 'https://evil.example#@github.com/owner/repo',
      'https://evil.example\\@github.com/owner/repo', 'ssh://git@evil.example?@github.com/owner/repo.git',
      'https://github.com:8443/owner/repo', 'https://github.com/owner/repo?', 'https://github.com/owner/repo#part', 'https://github.com/owner/repo/../other',
      'https://github.com/owner/%2e%2e', 'https://github.com/owner%2Frepo/x', 'https://github.com/owner/repo/extra', 'https://github.com/owner',
      'https://github.com/owner/..git', 'https://github.com/owner/...git', 'git@github.com:../repo.git', 'git@github.com:owner/re\npo', 'ext::sh -c x github.com/owner/repo',
      '/srv/github.com/owner/repo', '../owner/repo', 'file:///github.com/owner/repo', 'C:\\github.com\\owner\\repo', 'https://example.com/owner/repo', '',
    ];
    expect(misleading.filter((address) => findRepository(address))).toEqual([]);
    expect(findRepository('https://github.com.evil.example/owner/repo')).toMatchObject({ server: 'https://github.com.evil.example', isSetUp: false });
  });
});

describe('the repositories of a project', () => {
  test('first the one that the branch follows, then origin, each with its main branch, and no key of an address', async () => {
    const folder = createRepository();
    const key = ['key', 'in', 'the', 'address'].join('-');
    git(folder, 'remote', 'add', 'fork', `https://me:${key}@github.com/me/app.git`);
    git(folder, 'remote', 'add', 'origin', 'work:acme/app.git');
    git(folder, 'remote', 'add', 'copy', join(folder, 'elsewhere'));
    git(folder, 'config', 'url.git@gitlab.com:.insteadOf', 'work:');
    git(folder, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    git(folder, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    const origin = { forge: 'gitlab', server: 'https://gitlab.com', isSetUp: true, projectPath: 'acme/app', remote: 'origin', mainBranch: 'trunk' };
    const fork = { ...github('me', 'app'), remote: 'fork', mainBranch: undefined };
    expect(await readProjectRemotes(folder)).toEqual({ branch: 'main', repositories: [origin, fork] } as never);

    git(folder, 'config', 'branch.main.remote', 'fork');
    git(folder, 'config', 'branch.main.merge', 'refs/heads/main');
    mkdirSync(join(folder, 'inner'));
    const inInner = await readProjectRemotes(join(folder, 'inner'));
    expect(inInner.repositories).toEqual([fork, origin] as never);
    expect(JSON.stringify(inInner)).not.toContain(key);
  });

  test('a project without a remote and a folder without a repository have none', async () => {
    expect(await readProjectRemotes(createRepository())).toEqual({ branch: 'main', repositories: [] });
    const plain = mkdtempSync(join(tmpdir(), 'gv-remotes-'));
    folders.push(plain);
    expect(await readProjectRemotes(plain)).toEqual({ repositories: [] });
  });
});
