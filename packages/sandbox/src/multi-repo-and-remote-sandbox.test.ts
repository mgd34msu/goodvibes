import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertWithinAnyWorkspace,
  buildAppContainerWorkspaceAclSpec,
  buildIronProxySidecarConfig,
  buildSeatbeltProfile,
  DaytonaSandboxProvider,
  DockerIronProxySandboxProvider,
  ModalSandboxProvider,
  storeDaytonaSandboxCredentials,
  storeModalSandboxCredentials,
  storeVercelSandboxCredentials,
  VercelSandboxProvider,
  wrapContainedCommand,
  type ContainedRunOptions,
  type ContainedRunResult,
  type RemoteSandboxSecretsPort,
} from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMemorySecretsPort(): RemoteSandboxSecretsPort & {
  readonly stored: Map<string, { value: string; scope: 'daemon-needed' }>;
} {
  const stored = new Map<string, { value: string; scope: 'daemon-needed' }>();
  return {
    stored,
    set(key, value, scope) {
      stored.set(key, { value, scope });
    },
    get(key) {
      return stored.get(key)?.value;
    },
  };
}

describe('Multi-repo workspace containment', () => {
  test('assertWithinAnyWorkspace resolves files in primary and attached roots and fails closed outside them', () => {
    const base = makeTempDir('gv-p6-ws-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    const outside = join(base, 'outside');
    mkdirSync(join(repoA, 'src'), { recursive: true });
    mkdirSync(join(repoB, 'lib'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(repoA, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(repoB, 'lib', 'b.ts'), 'export const b = 2;\n');
    writeFileSync(join(outside, 'secret.txt'), 'nope\n');

    const realA = realpathSync(repoA);
    const realB = realpathSync(repoB);

    const hitA = assertWithinAnyWorkspace([repoA, repoB], 'src/a.ts');
    expect(hitA.root).toBe(realA);
    expect(hitA.resolvedPath).toBe(join(realA, 'src', 'a.ts'));

    const hitB = assertWithinAnyWorkspace([repoA, repoB], join(repoB, 'lib', 'b.ts'));
    expect(hitB.root).toBe(realB);
    expect(hitB.resolvedPath).toBe(join(realB, 'lib', 'b.ts'));

    const hitBRel = assertWithinAnyWorkspace([repoA, repoB], '../repo-b/lib/new-file.ts');
    expect(hitBRel.root).toBe(realB);
    expect(hitBRel.resolvedPath).toBe(join(realB, 'lib', 'new-file.ts'));

    expect(() => assertWithinAnyWorkspace([], 'src/a.ts')).toThrow();
    expect(() => assertWithinAnyWorkspace([repoA, repoB], join(outside, 'secret.txt'))).toThrow();
    expect(() => assertWithinAnyWorkspace([repoA, repoB], '../outside/secret.txt')).toThrow();
    expect(() => assertWithinAnyWorkspace(['/etc', repoA], 'src/a.ts')).toThrow();
  });

  test('assertWithinAnyWorkspace blocks symlinks escaping to outside or smuggling across roots', () => {
    const base = makeTempDir('gv-p6-sym-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    const outside = join(base, 'outside');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'secret\n');
    writeFileSync(join(repoB, 'b-secret.txt'), 'b-secret\n');

    symlinkSync(join(outside, 'secret.txt'), join(repoA, 'escape-outside'));
    symlinkSync(repoB, join(repoA, 'smuggle-b'));

    expect(() => assertWithinAnyWorkspace([repoA, repoB], join(repoA, 'escape-outside'))).toThrow();
    expect(() => assertWithinAnyWorkspace([repoA, repoB], 'escape-outside')).toThrow();
    // Cross-root symlink smuggling from repoA into repoB must fail closed to preserve per-root RO/RW isolation.
    expect(() => assertWithinAnyWorkspace([repoA, repoB], join(repoA, 'smuggle-b', 'b-secret.txt'))).toThrow();
    expect(() => assertWithinAnyWorkspace([repoA, repoB], 'smuggle-b/b-secret.txt')).toThrow();
  });

  test('extraRwBinds and extraRoBinds are honored across bwrap/seatbelt/AppContainer ACL builders and filter forbidden paths', () => {
    const base = makeTempDir('gv-p6-binds-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    const repoC = join(base, 'repo-c');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    mkdirSync(repoC, { recursive: true });

    const realB = realpathSync(repoB);
    const realC = realpathSync(repoC);

    const wrapped = wrapContainedCommand(['/bin/echo', 'ok'], {
      cwd: repoA,
      useBubblewrap: true,
      extraRwBinds: [repoB, '/etc'],
      extraRoBinds: [repoC, '/var/run'],
    });
    if (wrapped.sandboxBackend === 'bwrap') {
      const joined = wrapped.cmd.join(' ');
      expect(joined).toContain(`--bind ${realB} ${realB}`);
      expect(joined).toContain(`--ro-bind ${realC} ${realC}`);
      expect(joined).not.toContain('--bind /etc');
      expect(joined).not.toContain('--ro-bind /var/run');
    }

    const sbpl = buildSeatbeltProfile(repoA, true, base, undefined, {
      extraRwBinds: [repoB, '/etc'],
      extraRoBinds: [repoC, '/var/run'],
    });
    expect(sbpl).toContain(realB);
    expect(sbpl).toContain(realC);

    const winGrants = buildAppContainerWorkspaceAclSpec({
      workspacePath: 'C:\\Work\\repo-a',
      appContainerSid: 'GoodVibes.AppContainer.Iso.test',
      extraRwBinds: ['C:\\Work\\repo-b', 'C:\\Users\\alice\\.ssh'],
      extraRoBinds: ['C:\\Work\\repo-c', 'C:\\Users\\alice\\.goodvibes\\v4'],
    });
    expect(winGrants.some((g) => g.path === 'C:\\Work\\repo-b' && g.access === 'read-write')).toBe(true);
    expect(winGrants.some((g) => g.path === 'C:\\Work\\repo-c' && g.access === 'read-only')).toBe(true);
    expect(winGrants.some((g) => g.path.includes('.ssh') || g.path.includes('.goodvibes'))).toBe(false);
  });
});

describe('Remote sandbox providers', () => {
  test('DockerIronProxySandboxProvider isolates network when isolateNetwork=true, mounts 0600 sidecar config without secrets in argv, and connects sidecar to egress network', async () => {
    const base = makeTempDir('gv-remote-docker-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });

    const secrets = createMemorySecretsPort();
    secrets.set('UPSTREAM_API_KEY', 'up_secret_value_for_sidecar_only', 'daemon-needed');

    const recordedCalls: Array<{ argv: readonly string[]; opts: ContainedRunOptions }> = [];
    let observedConfigPath: string | undefined;
    let observedConfigMode: number | undefined;
    let observedConfigText: string | undefined;
    const stubRunner = async (argv: readonly string[], opts: ContainedRunOptions): Promise<ContainedRunResult> => {
      recordedCalls.push({ argv, opts });
      const mountArg = argv.find((a) => a.includes('target=/run/iron-proxy/config.json,readonly'));
      if (mountArg) {
        const match = /source=([^,]+),/.exec(mountArg);
        if (match?.[1] && existsSync(match[1])) {
          observedConfigPath = match[1];
          observedConfigMode = statSync(match[1]).mode & 0o777;
          observedConfigText = readFileSync(match[1], 'utf8');
        }
      }
      return {
        exitCode: 0,
        stdout: argv[1] === 'info' ? '26.1.0\n' : 'exec-ok\n',
        stderr: '',
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs: 1,
        sandboxedWithBwrap: false,
      };
    };

    const provider = new DockerIronProxySandboxProvider({
      allowedHosts: ['api.github.com'],
      egressRules: [
        { host: 'api.github.com', secretKey: 'UPSTREAM_API_KEY', headerName: 'Authorization', headerPrefix: 'Bearer ' },
      ],
      secrets,
      runCommand: stubRunner,
    });

    // 1. Isolated network: --network=none, --mount type=bind, zero sidecar, zero secrets in container argv
    const isoHandle = await provider.createSession({
      sessionId: 'iso1',
      cwd: repoA,
      extraRoBinds: [repoB],
      isolateNetwork: true,
      env: { SAFE_FLAG: '1', LEAKED_API_KEY: 'should_be_stripped' },
    });
    expect(isoHandle.isolateNetwork).toBe(true);
    expect(recordedCalls).toHaveLength(1);
    const isoArgv = recordedCalls[0]!.argv;
    expect(isoArgv).toContain('--network=none');
    expect(isoArgv).toContain('--cap-drop=ALL');
    expect(isoArgv).toContain('--read-only');
    expect(isoArgv).toContain('--mount');
    expect(isoArgv).not.toContain('-v');
    expect(isoArgv.join(' ')).toContain('SAFE_FLAG=1');
    expect(isoArgv.join(' ')).not.toContain('should_be_stripped');
    expect(isoArgv.join(' ')).not.toContain('up_secret_value_for_sidecar_only');

    // 2. Sidecar-proxied network: internal network + sidecar receives 0600 mounted config (ZERO secrets in argv!) + egress bridge attach
    recordedCalls.length = 0;
    const proxiedHandle = await provider.createSession({
      sessionId: 'prox1',
      cwd: repoA,
      isolateNetwork: false,
    });
    expect(proxiedHandle.isolateNetwork).toBe(false);
    expect(recordedCalls).toHaveLength(4);
    expect(recordedCalls[0]!.argv.slice(0, 4)).toEqual(['docker', 'network', 'create', '--internal']);
    const sidecarArgv = recordedCalls[1]!.argv.join(' ');
    const connectArgv = recordedCalls[2]!.argv;
    const workloadArgv = recordedCalls[3]!.argv.join(' ');
    expect(sidecarArgv).toContain('IRON_PROXY_CONFIG_FILE=/run/iron-proxy/config.json');
    expect(sidecarArgv).toContain('target=/run/iron-proxy/config.json,readonly');
    expect(sidecarArgv).not.toContain('IRON_PROXY_CONFIG=');
    expect(sidecarArgv).not.toContain('up_secret_value_for_sidecar_only');
    expect(observedConfigPath).toBeDefined();
    if (process.platform !== 'win32') {
      expect(observedConfigMode).toBe(0o600);
    }
    expect(observedConfigText).toContain('up_secret_value_for_sidecar_only');
    expect(connectArgv).toEqual(['docker', 'network', 'connect', 'bridge', 'gv-iron-proxy-prox1']);
    expect(workloadArgv).toContain('HTTP_PROXY=http://gv-iron-proxy-prox1:8080');
    expect(workloadArgv).not.toContain('up_secret_value_for_sidecar_only');

    const execRes = await provider.exec(proxiedHandle.id, ['echo', 'hello']);
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout).toBe('exec-ok\n');

    const health = await provider.healthCheck();
    expect(health.ok).toBe(true);

    await provider.destroySession(proxiedHandle.id);
    expect(existsSync(observedConfigPath!)).toBe(false);
    await provider.destroySession(isoHandle.id);
  });

  test('DockerIronProxySandboxProvider rejects flag-injected images, delimiter-injected mounts, and sensitive home subtrees', async () => {
    const base = makeTempDir('gv-remote-reject-');
    const repoA = join(base, 'repo-a');
    mkdirSync(repoA, { recursive: true });
    for (const sensitive of ['.ssh', '.aws', '.gnupg', '.docker', '.kube', '.goodvibes']) {
      mkdirSync(join(base, sensitive), { recursive: true });
    }
    const stubRunner = async (): Promise<ContainedRunResult> => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: false,
      truncated: false,
      durationMs: 1,
      sandboxedWithBwrap: false,
    });
    const provider = new DockerIronProxySandboxProvider({ runCommand: stubRunner });

    // Image flag / whitespace injection
    await expect(provider.createSession({ cwd: repoA, image: '--privileged' })).rejects.toThrow(/Invalid Docker/i);
    await expect(provider.createSession({ cwd: repoA, image: 'debian:slim --privileged' })).rejects.toThrow(/Invalid Docker/i);
    expect(() => new DockerIronProxySandboxProvider({ defaultImage: '-v /:/host' })).toThrow(/Invalid Docker/i);
    expect(() => new DockerIronProxySandboxProvider({ proxyImage: '--net=host' })).toThrow(/Invalid Docker/i);

    // Bind mount delimiter injection (:, ,, newline)
    await expect(provider.createSession({ cwd: repoA, extraRwBinds: [`${repoA}:/etc:rw`] })).rejects.toThrow(/unsafe delimiter/i);
    await expect(provider.createSession({ cwd: repoA, extraRoBinds: [`${repoA},readonly=false`] })).rejects.toThrow(/unsafe delimiter/i);
    await expect(provider.createSession({ cwd: repoA, extraRoBinds: [`${repoA}\nfoo`] })).rejects.toThrow(/unsafe delimiter/i);

    // Sensitive credential/config directories blocked in cwd, extraRwBinds, and extraRoBinds
    for (const sensitive of ['.ssh', '.aws', '.gnupg', '.docker', '.kube', '.goodvibes']) {
      const target = join(base, sensitive);
      await expect(provider.createSession({ cwd: target })).rejects.toThrow(/sensitive|Refused/i);
      await expect(provider.createSession({ cwd: repoA, extraRwBinds: [target] })).rejects.toThrow(/sensitive|Refused/i);
      await expect(provider.createSession({ cwd: repoA, extraRoBinds: [target] })).rejects.toThrow(/sensitive|Refused/i);
    }
  });

  test('iron-proxy refuses cloud metadata and private egress hosts fail-closed', () => {
    expect(() =>
      buildIronProxySidecarConfig({
        sessionId: 'bad1',
        isolateNetwork: false,
        allowedHosts: ['169.254.169.254'],
      }),
    ).toThrow(/restricted|metadata/i);

    expect(() =>
      buildIronProxySidecarConfig({
        sessionId: 'bad2',
        isolateNetwork: false,
        allowedHosts: ['metadata.google.internal'],
      }),
    ).toThrow(/restricted|metadata/i);

    expect(() =>
      buildIronProxySidecarConfig({
        sessionId: 'bad3',
        isolateNetwork: false,
        allowedHosts: ['127.0.0.1'],
      }),
    ).toThrow(/restricted|metadata/i);
  });

  test('Modal, Daytona, and Vercel providers store daemon-needed credentials, obey isolateNetwork, and enforce HTTPS SSRF guards', async () => {
    const secrets = createMemorySecretsPort();
    storeModalSandboxCredentials(secrets, { tokenId: 'modal_id_test_01', tokenSecret: 'modal_sec_test_01' });
    storeDaytonaSandboxCredentials(secrets, { apiKey: 'daytona_key_test_01' });
    storeVercelSandboxCredentials(secrets, { token: 'vercel_tok_test_01' });

    expect(secrets.stored.get('MODAL_TOKEN_ID')?.scope).toBe('daemon-needed');
    expect(secrets.stored.get('MODAL_TOKEN_SECRET')?.scope).toBe('daemon-needed');
    expect(secrets.stored.get('DAYTONA_API_KEY')?.scope).toBe('daemon-needed');
    expect(secrets.stored.get('VERCEL_TOKEN')?.scope).toBe('daemon-needed');

    // SSRF / non-HTTPS base URLs fail closed at construction
    expect(() => new ModalSandboxProvider({ baseUrl: 'http://api.modal.com', secrets })).toThrow();
    expect(() => new DaytonaSandboxProvider({ baseUrl: 'https://169.254.169.254', secrets })).toThrow();
    expect(() => new VercelSandboxProvider({ baseUrl: 'https://127.0.0.1', secrets })).toThrow();

    const captured: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const stubFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rawBody = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      captured.push({ url, method: init?.method ?? 'GET', body: rawBody });
      return new Response(
        JSON.stringify({ id: 'sb_stub_1', sandbox_id: 'sb_stub_1', exitCode: 0, stdout: 'remote-ok', stderr: '' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const modal = new ModalSandboxProvider({ secrets, fetchImpl: stubFetch });
    const mSession = await modal.createSession({ cwd: '/tmp', isolateNetwork: true });
    expect(mSession.id).toBe('sb_stub_1');
    expect(captured.at(-1)?.body?.['block_network']).toBe(true);
    expect((await modal.exec(mSession.id, ['pwd'])).stdout).toBe('remote-ok');
    expect((await modal.healthCheck()).ok).toBe(true);
    await modal.destroySession(mSession.id);

    const daytona = new DaytonaSandboxProvider({ secrets, fetchImpl: stubFetch });
    const dSession = await daytona.createSession({ cwd: '/tmp', isolateNetwork: true });
    expect(captured.at(-1)?.body?.['networkBlockAll']).toBe(true);
    expect((await daytona.exec(dSession.id, ['pwd'])).stdout).toBe('remote-ok');
    await daytona.destroySession(dSession.id);

    const vercel = new VercelSandboxProvider({ secrets, fetchImpl: stubFetch });
    const vSession = await vercel.createSession({ cwd: '/tmp', isolateNetwork: true });
    expect(captured.at(-1)?.body?.['networkPolicy']).toBe('deny-all');
    expect((await vercel.exec(vSession.id, ['pwd'])).stdout).toBe('remote-ok');
    await vercel.destroySession(vSession.id);
  });
});
