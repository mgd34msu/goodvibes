import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openGitServers, setTrustedFolderCheck } from './index.ts';
import { certificateFor, ownAuthority } from './own-certificate.ts';

const COMMIT = '1'.repeat(40);
const packet = (text: string): string => (text.length + 4).toString(16).padStart(4, '0') + text;

test('the Git of a command signs in to the repository of the project as the person does, without having the sign-in, and to no other', async () => {
  const names = ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
  const before = names.map((name) => [name, process.env[name]] as const);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-servers-')));
  const secret = Buffer.from('person:made-up').toString('base64');
  const asked: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: certificateFor('localhost'),
    fetch(req) {
      const isSignedIn = req.headers.get('authorization') === `Basic ${secret}`;
      asked.push(`${new URL(req.url).pathname} ${isSignedIn}`);
      if (!isSignedIn) return new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="git"' } });
      return new Response(`${packet('# service=git-upload-pack\n')}0000${packet(`${COMMIT} refs/heads/main\0agent=test\n`)}0000`, { headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } });
    },
  });
  setTrustedFolderCheck(() => true);
  try {
    for (const name of names) delete process.env[name];
    process.env['HOME'] = home;
    const own = `https://localhost:${server.port}/own.git`;
    const project = join(home, 'project');
    mkdirSync(project);
    writeFileSync(join(home, 'authority.pem'), ownAuthority());
    writeFileSync(join(home, '.gitconfig'), `[http]\n\tsslCAInfo = ${join(home, 'authority.pem')}\n[credential]\n\thelper = "!f() { echo username=person; echo password=made-up; }; f"\n`);
    for (const args of [['init', '-q'], ['remote', 'add', 'origin', own]]) Bun.spawnSync(['git', ...args], { cwd: project });

    const servers = await openGitServers({ folders: [project], mayPush: () => false, clones: [], namesGit: true });
    // As in the sandbox, where the settings of the person are closed.
    const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', HOME: join(home, 'none'), GIT_CONFIG_NOSYSTEM: '1' };
    servers.addTo(env, { sandboxedWithBwrap: false, containmentStatus: 'active' });
    // Nor the word by which GoodVibes knows the command: on macOS other commands can see this.
    expect(JSON.stringify(env)).not.toMatch(/made-up|person|[0-9a-f]{64}/);
    const look = async (what: string): Promise<string> => {
      const proc = Bun.spawn(['git', 'ls-remote', what], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' });
      const [out, said] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return `${out}${said}`;
    };

    const said = await look('origin');
    expect(said).toContain(`${COMMIT}\trefs/heads/main`);
    expect(asked).toEqual(['/own.git/info/refs false', '/own.git/info/refs true']);
    asked.length = 0;
    const other = await look(own.replace('own.git', 'other.git'));
    expect(other).not.toContain(COMMIT);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((line) => line.endsWith('true'))).toEqual([]);
    expect(servers.notes(other).join('\n')).toContain(`https://localhost:${server.port}/other`);
    servers.end();
    asked.length = 0;
    expect(await look('origin')).not.toContain(COMMIT);
    expect(asked).toEqual([]);
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    setTrustedFolderCheck(() => false);
    void server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});
