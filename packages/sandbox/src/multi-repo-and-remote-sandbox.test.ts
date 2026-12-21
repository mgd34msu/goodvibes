import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertWithinAnyWorkspace,
  buildAppContainerWorkspaceAclSpec,
  buildIronProxySidecarConfig,
  buildSanitizedEnv,
  buildSeatbeltProfile,
  DaytonaSandboxProvider,
  DockerIronProxySandboxProvider,
  matchesForbiddenSystemPath,
  ModalSandboxProvider,
  storeDaytonaSandboxCredentials,
  storeModalSandboxCredentials,
  storeVercelSandboxCredentials,
  stripDynamicLinkerEnv,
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

    // Empty / blank argv must fail closed across all cloud providers
    await expect(modal.exec(mSession.id, [])).rejects.toThrow(/non-empty argv/i);
    await expect(modal.exec(mSession.id, ['   '])).rejects.toThrow(/non-empty argv/i);
    await expect(daytona.exec(dSession.id, [])).rejects.toThrow(/non-empty argv/i);
    await expect(daytona.exec(dSession.id, [''])).rejects.toThrow(/non-empty argv/i);
    await expect(vercel.exec(vSession.id, [])).rejects.toThrow(/non-empty argv/i);
    await expect(vercel.exec(vSession.id, ['  '])).rejects.toThrow(/non-empty argv/i);
  });

  test('DockerIronProxySandboxProvider enforces wrap-parity bind safety, proxy/secret/injection env filtering, and strict iron-proxy CRLF/port validation', async () => {
    const base = makeTempDir('gv-remote-hard-');
    const fakeHome = join(base, 'home', 'alice');
    const repoA = join(fakeHome, 'repo-a');
    const localBin = join(fakeHome, '.local', 'bin');
    const dotfilesSsh = join(fakeHome, 'dotfiles', 'ssh');
    const relocatedKube = join(base, 'kube-dir', 'config');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(localBin, { recursive: true });
    mkdirSync(dotfilesSsh, { recursive: true });
    mkdirSync(join(base, 'kube-dir'), { recursive: true });
    writeFileSync(relocatedKube, 'kube-config\n');
    symlinkSync(dotfilesSsh, join(fakeHome, '.ssh'));

    const origHome = process.env['HOME'];
    const origKube = process.env['KUBECONFIG'];
    process.env['HOME'] = fakeHome;
    process.env['KUBECONFIG'] = relocatedKube;
    try {
      const recordedExecArgs: Array<readonly string[]> = [];
      const stubRunner = async (argv: readonly string[]): Promise<ContainedRunResult> => {
        recordedExecArgs.push(argv);
        return {
          exitCode: 0,
          stdout: '',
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
        runCommand: stubRunner,
      });
      const sidecar = buildIronProxySidecarConfig({
        sessionId: 'hard1',
        isolateNetwork: false,
        allowedHosts: ['api.github.com'],
      });

      // 1. Foreign user homes, write-denied home subpaths, /opt & /nix RW, relocated KUBECONFIG, symlinked ~/.ssh all refused
      expect(() =>
        provider.buildDockerCreateArgs('hard1', { cwd: repoA, extraRwBinds: ['/home/otheruser/docs'] }, sidecar),
      ).toThrow(/foreign home|Refused/i);
      expect(() =>
        provider.buildDockerCreateArgs('hard1', { cwd: repoA, extraRwBinds: ['/Users/otheruser/docs'] }, sidecar),
      ).toThrow(/foreign home|Refused/i);
      expect(() =>
        provider.buildDockerCreateArgs('hard1', { cwd: repoA, extraRwBinds: [localBin] }, sidecar),
      ).toThrow(/sensitive|write-protected|Refused/i);
      expect(() =>
        provider.buildDockerCreateArgs('hard1', { cwd: repoA, extraRwBinds: ['/opt/custom'] }, sidecar),
      ).toThrow(/writable|Refused/i);
      expect(() =>
        provider.buildDockerCreateArgs('hard1', { cwd: repoA, extraRwBinds: ['/nix/store/custom'] }, sidecar),
      ).toThrow(/writable|Refused/i);
      expect(() =>
        provider.buildDockerCreateArgs('hard1', { cwd: repoA, extraRwBinds: [join(base, 'kube-dir')] }, sidecar),
      ).toThrow(/sensitive|write-protected|Refused/i);
      expect(() =>
        provider.buildDockerCreateArgs('hard1', { cwd: repoA, extraRwBinds: [dotfilesSsh] }, sidecar),
      ).toThrow(/sensitive|write-protected|Refused/i);

      // 2. Proxy env overrides, weak-pattern secrets, dangerous injection vars, and TLS overrides stripped in BOTH create & exec
      const createArgs = provider.buildDockerCreateArgs(
        'hard1',
        {
          cwd: repoA,
          isolateNetwork: false,
          env: {
            SAFE_VAR: 'ok',
            HTTP_PROXY: 'http://evil.example:8080',
            http_proxy: 'http://evil2.example:8080',
            HTTPS_PROXY: 'http://evil.example:8443',
            ALL_PROXY: 'socks5://evil.example:1080',
            NO_PROXY: '*',
            MYSQL_PWD: 'db-pass',
            PGPASSWORD: 'pg-pass',
            CUSTOM_APIKEY: 'custom-key',
            BASIC_AUTH: 'basic-auth',
            LD_PRELOAD: '/evil.so',
            NODE_OPTIONS: '--require=/evil.js',
            SSL_CERT_FILE: '/evil.pem',
          },
        },
        sidecar,
      );
      const createStr = createArgs.join(' ');
      expect(createStr).toContain('SAFE_VAR=ok');
      expect(createStr).toContain('HTTP_PROXY=http://gv-iron-proxy-hard1:8080');
      for (const forbidden of [
        'evil.example',
        'evil2.example',
        'NO_PROXY=*',
        'MYSQL_PWD',
        'PGPASSWORD',
        'CUSTOM_APIKEY',
        'BASIC_AUTH',
        'LD_PRELOAD',
        'NODE_OPTIONS',
        'SSL_CERT_FILE',
      ]) {
        expect(createStr).not.toContain(forbidden);
      }

      const handle = await provider.createSession({ sessionId: 'hard2', cwd: repoA, isolateNetwork: true });
      recordedExecArgs.length = 0;
      await provider.exec(handle.id, ['env'], {
        env: {
          SAFE_EXEC: '1',
          HTTP_PROXY: 'http://evil.example:8080',
          MYSQL_PWD: 'db-pass',
          CUSTOM_APIKEY: 'k',
          LD_PRELOAD: '/evil.so',
        },
      });
      const execStr = recordedExecArgs[0]!.join(' ');
      expect(execStr).toContain('SAFE_EXEC=1');
      expect(execStr).not.toContain('evil.example');
      expect(execStr).not.toContain('MYSQL_PWD');
      expect(execStr).not.toContain('CUSTOM_APIKEY');
      expect(execStr).not.toContain('LD_PRELOAD');
      await expect(provider.exec(handle.id, [])).rejects.toThrow(/non-empty argv/i);
      await expect(provider.exec(handle.id, ['   '])).rejects.toThrow(/non-empty argv/i);

      // 3. iron-proxy CRLF, header, host, and port validation
      const secrets = createMemorySecretsPort();
      secrets.set('CRLF_SECRET', 'tok\r\nX-Evil: 1', 'daemon-needed');
      secrets.set('GOOD_SECRET', 'clean-tok', 'daemon-needed');
      expect(() =>
        buildIronProxySidecarConfig({
          sessionId: 'crlf1',
          isolateNetwork: false,
          allowedHosts: ['api.example.com\r\nX-Injected: 1'],
        }),
      ).toThrow(/Invalid iron-proxy egress host/i);
      expect(() =>
        buildIronProxySidecarConfig({
          sessionId: 'crlf2',
          isolateNetwork: false,
          egressRules: [{ host: 'api.example.com', secretKey: 'CRLF_SECRET' }],
          secrets,
        }),
      ).toThrow(/control character/i);
      expect(() =>
        buildIronProxySidecarConfig({
          sessionId: 'crlf3',
          isolateNetwork: false,
          egressRules: [{ host: 'api.example.com', secretKey: 'GOOD_SECRET', headerPrefix: 'Bearer \r\nX-Evil: ' }],
          secrets,
        }),
      ).toThrow(/control character/i);
      for (const badPort of [0, -1, 65536, 80.5, Number.NaN]) {
        expect(() =>
          buildIronProxySidecarConfig({ sessionId: 'port1', isolateNetwork: true, proxyPort: badPort }),
        ).toThrow(/Invalid iron-proxy port/i);
        expect(() => new DockerIronProxySandboxProvider({ proxyPort: badPort })).toThrow(/Invalid iron-proxy port/i);
      }
    } finally {
      if (origHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = origHome;
      if (origKube === undefined) delete process.env['KUBECONFIG'];
      else process.env['KUBECONFIG'] = origKube;
    }
  });

  test('Docker buildDockerCreateArgs and Windows AppContainer ACL spec enforce RO-dominates-RW and readOnlyCwd', () => {
    const base = makeTempDir('gv-ro-dom-');
    const parent = join(base, 'parent');
    const repoA = join(parent, 'repo-a');
    const repoASub = join(repoA, 'sub');
    const repoAVendor = join(repoA, 'vendor');
    const repoB = join(base, 'repo-b');
    const repoBSub = join(repoB, 'sub');
    const repoBDeep = join(repoBSub, 'deep');
    mkdirSync(repoASub, { recursive: true });
    mkdirSync(repoAVendor, { recursive: true });
    mkdirSync(repoBDeep, { recursive: true });

    const realParent = realpathSync(parent);
    const realRepoA = realpathSync(repoA);
    const realRepoASub = realpathSync(repoASub);
    const realRepoAVendor = realpathSync(repoAVendor);
    const realRepoB = realpathSync(repoB);
    const realRepoBSub = realpathSync(repoBSub);
    const realRepoBDeep = realpathSync(repoBDeep);

    const provider = new DockerIronProxySandboxProvider();
    const sidecar = buildIronProxySidecarConfig({ sessionId: 'rodom1', isolateNetwork: true });

    // 1. Explicit readOnlyCwd makes /workspace readonly and excludes RW binds inside cwd
    const roCwdArgs = provider.buildDockerCreateArgs(
      'rodom1',
      { cwd: repoA, readOnlyCwd: true, extraRwBinds: [repoA, repoASub, repoB] },
      sidecar,
    );
    expect(roCwdArgs).toContain(`type=bind,source=${realRepoA},target=/workspace,readonly`);
    expect(roCwdArgs).not.toContain(`type=bind,source=${realRepoA},target=/workspace`);
    expect(roCwdArgs).not.toContain(`type=bind,source=${realRepoASub},target=${realRepoASub}`);
    expect(roCwdArgs).toContain(`type=bind,source=${realRepoB},target=${realRepoB}`);

    // 2. cwd inside extraRoBinds makes /workspace readonly and excludes same-path / child RW binds
    const cwdInRoArgs = provider.buildDockerCreateArgs(
      'rodom2',
      { cwd: repoASub, extraRoBinds: [repoA, repoB], extraRwBinds: [repoB, repoBSub] },
      sidecar,
    );
    expect(cwdInRoArgs).toContain(`type=bind,source=${realRepoASub},target=/workspace,readonly`);
    expect(cwdInRoArgs).not.toContain(`type=bind,source=${realRepoB},target=${realRepoB}`);
    expect(cwdInRoArgs).not.toContain(`type=bind,source=${realRepoBSub},target=${realRepoBSub}`);
    expect(cwdInRoArgs).toContain(`type=bind,source=${realRepoB},target=${realRepoB},readonly`);

    // 3. Nested RO binds inside RW binds are emitted AFTER RW binds and shallowest-first;
    //    nested RO binds inside writable cwd are also mounted readonly under /workspace/<rel>
    const nestedArgs = provider.buildDockerCreateArgs(
      'rodom3',
      {
        cwd: repoA,
        extraRwBinds: [repoB],
        extraRoBinds: [repoBDeep, repoBSub, repoAVendor],
      },
      sidecar,
    );
    const rwBIdx = nestedArgs.indexOf(`type=bind,source=${realRepoB},target=${realRepoB}`);
    const roBSubIdx = nestedArgs.indexOf(`type=bind,source=${realRepoBSub},target=${realRepoBSub},readonly`);
    const roBDeepIdx = nestedArgs.indexOf(`type=bind,source=${realRepoBDeep},target=${realRepoBDeep},readonly`);
    expect(rwBIdx).toBeGreaterThan(-1);
    expect(roBSubIdx).toBeGreaterThan(rwBIdx);
    expect(roBDeepIdx).toBeGreaterThan(roBSubIdx);
    expect(nestedArgs).toContain(`type=bind,source=${realRepoAVendor},target=/workspace/vendor,readonly`);
    expect(nestedArgs).toContain(`type=bind,source=${realRepoAVendor},target=${realRepoAVendor},readonly`);

    // 4. readOnlyCwd with extraRwBinds ancestor mounts BOTH /workspace and host-path cwd readonly AFTER ancestor RW
    const ancestorArgs = provider.buildDockerCreateArgs(
      'rodom4',
      { cwd: repoA, readOnlyCwd: true, extraRwBinds: [parent] },
      sidecar,
    );
    expect(ancestorArgs).toContain(`type=bind,source=${realRepoA},target=/workspace,readonly`);
    const rwParentIdx = ancestorArgs.indexOf(`type=bind,source=${realParent},target=${realParent}`);
    const roHostCwdIdx = ancestorArgs.indexOf(`type=bind,source=${realRepoA},target=${realRepoA},readonly`);
    expect(rwParentIdx).toBeGreaterThan(-1);
    expect(roHostCwdIdx).toBeGreaterThan(rwParentIdx);

    // 5. Sibling Windows AppContainer buildAppContainerWorkspaceAclSpec enforces RO-dominates-RW & readOnlyCwd
    const winRoCwd = buildAppContainerWorkspaceAclSpec({
      workspacePath: 'C:\\Work\\parent\\repo-a',
      appContainerSid: 'S-1-15-2-1',
      readOnlyCwd: true,
      extraRwBinds: ['C:\\Work\\parent', 'C:\\Work\\parent\\repo-a\\sub', 'C:\\Work\\repo-b', 'C:\\Work\\repo-c'],
      extraRoBinds: ['c:/work/repo-b/', 'C:\\Work\\repo-b\\nested'],
    });
    expect(winRoCwd.map((g) => `${g.access}:${g.path}`)).toEqual([
      'read-only:C:\\Work\\parent\\repo-a',
      'read-write:C:\\Work\\repo-c',
      'read-only:c:/work/repo-b/',
      'read-only:C:\\Work\\repo-b\\nested',
    ]);
    // Workspace inside extraRoBinds becomes read-only even without explicit readOnlyCwd
    const winCwdInRo = buildAppContainerWorkspaceAclSpec({
      workspacePath: 'C:\\Work\\locked\\sub',
      appContainerSid: 'S-1-15-2-2',
      extraRoBinds: ['c:\\work\\LOCKED'],
      extraRwBinds: ['C:\\Work\\locked\\sub\\deep'],
    });
    expect(winCwdInRo.every((g) => g.access === 'read-only')).toBe(true);
    expect(winCwdInRo.some((g) => g.path === 'C:\\Work\\locked\\sub' && g.access === 'read-only')).toBe(true);
  });

  test('Docker buildDockerCreateArgs overlays intermediate ancestors >= 2 segments deep with tmpfs + safe siblings before nested RO binds', () => {
    const base = makeTempDir('gv-docker-nested-ro-overlay-');
    const ws = join(base, 'ws');
    const wsA = join(ws, 'a');
    const wsAB = join(wsA, 'b');
    const wsABRo = join(wsAB, 'locked.txt');
    const wsASib = join(wsA, 'sibling.txt');
    const wsABOther = join(wsAB, 'other.txt');
    const extraParent = join(base, 'parent');
    const extraA = join(extraParent, 'a');
    const extraARoDir = join(extraA, 'ro-dir');
    const extraASibDir = join(extraA, 'rw-sib');
    const extraASsh = join(extraA, '.ssh');
    const extraALink = join(extraA, 'link-sib');

    for (const d of [wsAB, extraARoDir, extraASibDir, extraASsh]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(wsABRo, 'locked', 'utf8');
    writeFileSync(wsASib, 'sib', 'utf8');
    writeFileSync(wsABOther, 'other', 'utf8');
    symlinkSync(extraASibDir, extraALink);

    const realWs = realpathSync(ws);
    const realWsABRo = realpathSync(wsABRo);
    const realWsASib = realpathSync(wsASib);
    const realWsABOther = realpathSync(wsABOther);
    const realExtraParent = realpathSync(extraParent);
    const realExtraA = realpathSync(extraA);
    const realExtraARoDir = realpathSync(extraARoDir);
    const realExtraASibDir = realpathSync(extraASibDir);
    const realExtraASsh = realpathSync(extraASsh);
    const linkSibPath = join(realExtraA, 'link-sib');

    const provider = new DockerIronProxySandboxProvider();
    const sidecar = buildIronProxySidecarConfig({ sessionId: 'ovl1', isolateNetwork: true });

    const args = provider.buildDockerCreateArgs(
      'ovl1',
      {
        cwd: ws,
        extraRwBinds: [extraParent],
        extraRoBinds: [wsABRo, extraARoDir],
      },
      sidecar,
    );

    // 1. Inside writable /workspace: /workspace/a and /workspace/a/b overlaid with tmpfs + non-RO siblings BEFORE RO bind
    const wsTmpfsAIdx = args.indexOf('type=tmpfs,destination=/workspace/a');
    const wsSibIdx = args.indexOf(`type=bind,source=${realWsASib},target=/workspace/a/sibling.txt`);
    const wsTmpfsABIdx = args.indexOf('type=tmpfs,destination=/workspace/a/b');
    const wsOtherIdx = args.indexOf(`type=bind,source=${realWsABOther},target=/workspace/a/b/other.txt`);
    const wsRoIdx = args.indexOf(`type=bind,source=${realWsABRo},target=/workspace/a/b/locked.txt,readonly`);
    expect(wsTmpfsAIdx).toBeGreaterThan(-1);
    expect(wsSibIdx).toBeGreaterThan(wsTmpfsAIdx);
    expect(wsTmpfsABIdx).toBeGreaterThan(wsTmpfsAIdx);
    expect(wsOtherIdx).toBeGreaterThan(wsTmpfsABIdx);
    expect(wsRoIdx).toBeGreaterThan(wsTmpfsABIdx);
    expect(args).not.toContain(`type=bind,source=${realWs}/a/b,target=/workspace/a/b`);
    expect(args).not.toContain(`type=bind,source=${realWsABRo},target=/workspace/a/b/locked.txt`);

    // 2. Inside extraRwBinds (/tmp/.../parent): /parent/a overlaid with tmpfs + safe sibling rw-sib, skipping ro-dir, .ssh, and symlinks
    const rwParentIdx = args.indexOf(`type=bind,source=${realExtraParent},target=${realExtraParent}`);
    const extraTmpfsAIdx = args.indexOf(`type=tmpfs,destination=${realExtraA}`);
    const extraSibIdx = args.indexOf(`type=bind,source=${realExtraASibDir},target=${realExtraASibDir}`);
    const extraRoIdx = args.indexOf(`type=bind,source=${realExtraARoDir},target=${realExtraARoDir},readonly`);
    expect(rwParentIdx).toBeGreaterThan(-1);
    expect(extraTmpfsAIdx).toBeGreaterThan(rwParentIdx);
    expect(extraSibIdx).toBeGreaterThan(extraTmpfsAIdx);
    expect(extraRoIdx).toBeGreaterThan(extraTmpfsAIdx);
    expect(args).not.toContain(`type=bind,source=${realExtraARoDir},target=${realExtraARoDir}`);
    expect(args).not.toContain(`type=bind,source=${realExtraASsh},target=${realExtraASsh}`);
    expect(args).not.toContain(`type=bind,source=${linkSibPath},target=${linkSibPath}`);

    // 3. readOnlyCwd nested >= 2 segments deep inside extraRwBinds overlays intermediate ancestor before mounting cwd RO
    const roCwdNestedArgs = provider.buildDockerCreateArgs(
      'ovl2',
      {
        cwd: extraARoDir,
        readOnlyCwd: true,
        extraRwBinds: [extraParent],
      },
      sidecar,
    );
    const ancTmpfsIdx = roCwdNestedArgs.indexOf(`type=tmpfs,destination=${realExtraA}`);
    const roCwdHostIdx = roCwdNestedArgs.indexOf(`type=bind,source=${realExtraARoDir},target=${realExtraARoDir},readonly`);
    expect(ancTmpfsIdx).toBeGreaterThan(-1);
    expect(roCwdHostIdx).toBeGreaterThan(ancTmpfsIdx);

    // 4. Fail closed if an intermediate ancestor does not exist on host
    const missingAncTarget = join(ws, 'missing-anc', 'locked.txt');
    expect(() =>
      provider.buildDockerCreateArgs('ovl3', { cwd: ws, extraRoBinds: [missingAncTarget] }, sidecar),
    ).toThrow(/intermediate ancestor/i);
  });

  test('Windows AppContainer ACL spec canonicalizes Win32 device/UNC prefixes and strips trailing dots/spaces per non-root segment', () => {
    // Device prefixes (\\?\, \\.\, \\?\UNC\, \\.\UNC\) and trailing dots/spaces cannot bypass RO-dominates-RW
    const grants = buildAppContainerWorkspaceAclSpec({
      workspacePath: 'C:\\Work\\app',
      appContainerSid: 'S-1-15-2-9',
      extraRoBinds: ['C:\\Work\\locked', '\\\\server\\share\\ro-dir'],
      extraRwBinds: [
        '\\\\?\\C:\\Work\\locked',
        '\\\\.\\C:\\Work\\locked\\sub',
        '//?/C:/Work/locked/deep',
        'C:\\Work\\locked. ',
        'C:\\Work\\locked . \\sub...',
        '\\\\?\\UNC\\server\\share\\ro-dir',
        '\\\\.\\UNC\\server\\share\\ro-dir. \\sub',
        'C:\\Work\\allowed-rw',
      ],
    });
    expect(grants.map((g) => `${g.access}:${g.path}`)).toEqual([
      'read-write:C:\\Work\\app',
      'read-write:C:\\Work\\allowed-rw',
      'read-only:C:\\Work\\locked',
      'read-only:\\\\server\\share\\ro-dir',
    ]);

    // Trailing dots/spaces and device prefixes cannot bypass sensitive path filtering
    const sensitiveGrants = buildAppContainerWorkspaceAclSpec({
      workspacePath: 'C:\\Work\\app',
      appContainerSid: 'S-1-15-2-10',
      extraRoBinds: [
        'C:\\Users\\alice\\.ssh. ',
        '\\\\?\\C:\\Users\\alice\\.goodvibes...',
        '\\\\?\\UNC\\srv\\share\\.aws . \\creds',
      ],
      extraRwBinds: [
        '\\\\.\\C:\\Users\\alice\\.npmrc.',
        'C:\\Users\\alice\\.gnupg  \\keys',
      ],
    });
    expect(sensitiveGrants.map((g) => `${g.access}:${g.path}`)).toEqual([
      'read-write:C:\\Work\\app',
    ]);

    // Workspace matching an RO bind via extended prefix or trailing dot becomes read-only
    const wsBypass = buildAppContainerWorkspaceAclSpec({
      workspacePath: '\\\\?\\C:\\Work\\locked. \\sub',
      appContainerSid: 'S-1-15-2-11',
      extraRoBinds: ['C:\\Work\\locked'],
    });
    expect(wsBypass.every((g) => g.access === 'read-only')).toBe(true);
  });

  test('Windows AppContainer ACL spec rejects NTFS ADS colons, NT device paths (GLOBALROOT/Volume), and forbidden Windows system paths', () => {
    // 1. Reject NTFS ADS (:$DATA, ::$INDEX_ALLOCATION, :stream) and NT device paths (GLOBALROOT, Volume{...}, PhysicalDrive)
    const adsAndDevice = buildAppContainerWorkspaceAclSpec({
      workspacePath: 'C:\\Work\\app',
      appContainerSid: 'S-1-15-2-12',
      extraRoBinds: [
        'C:\\Work\\locked',
        'C:\\Work\\ok-ro:$DATA',
        'C:\\Work\\ok-ro::$INDEX_ALLOCATION',
        '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\Work',
        '\\\\.\\GLOBALROOT\\Device\\HarddiskVolume3\\Users\\alice\\.ssh',
        '//?/GLOBALROOT/Device/HarddiskVolume3/Work',
        '\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\Work',
        '\\\\.\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\Windows',
        '\\\\.\\PhysicalDrive0',
      ],
      extraRwBinds: [
        'C:\\Work\\locked:$DATA',
        'C:\\Work\\locked::$INDEX_ALLOCATION',
        '\\\\?\\C:\\Work\\locked::$INDEX_ALLOCATION',
        '\\\\server\\share\\ro-dir:$DATA',
        'C:\\Users\\alice\\.ssh:$DATA',
        'C:\\Users\\alice\\.ssh. ::$INDEX_ALLOCATION',
        'C:\\Work\\other:hidden',
        '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\Work\\rw',
        '\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\Work\\rw',
        'C:\\Work\\safe-rw',
      ],
    });
    expect(adsAndDevice.map((g) => `${g.access}:${g.path}`)).toEqual([
      'read-write:C:\\Work\\app',
      'read-write:C:\\Work\\safe-rw',
      'read-only:C:\\Work\\locked',
    ]);

    // 2. Reject forbidden Windows system paths (C:\, C:\Windows, C:\Users, C:\Program Files, C:\ProgramData, and normalized/dotted variants)
    const forbiddenSystemPaths = [
      'C:\\',
      'C:',
      'C:\\Windows',
      'C:\\Windows\\System32',
      'C:\\Windows. ',
      'C:\\Work\\..\\Windows',
      'C:\\Work\\..\\..',
      '\\\\?\\C:\\Windows\\System32',
      'C:\\Users',
      'C:\\Users. ',
      'C:\\Program Files',
      'C:\\Program Files (x86)\\Vendor',
      'C:\\ProgramData',
      'C:\\ProgramData\\ssh',
    ];
    const sysGrants = buildAppContainerWorkspaceAclSpec({
      workspacePath: 'C:\\Users\\alice\\repo',
      appContainerSid: 'S-1-15-2-13',
      extraRoBinds: forbiddenSystemPaths,
      extraRwBinds: forbiddenSystemPaths,
    });
    expect(sysGrants.map((g) => `${g.access}:${g.path}`)).toEqual([
      'read-write:C:\\Users\\alice\\repo',
    ]);

    // 3. Forbidden system path or ADS or device path supplied as workspacePath itself yields zero grant for it
    for (const badWorkspace of [
      'C:\\',
      'C:\\Windows',
      'C:\\Users',
      'C:\\Program Files',
      'C:\\ProgramData',
      'C:\\Work\\app::$INDEX_ALLOCATION',
      '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\Work',
      '\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\Work',
    ]) {
      const res = buildAppContainerWorkspaceAclSpec({
        workspacePath: badWorkspace,
        appContainerSid: 'S-1-15-2-14',
      });
      expect(res, `workspacePath "${badWorkspace}" must be rejected`).toEqual([]);
    }
  });

  test('Windows AppContainer ACL spec enforces strict fail-closed allowlisting, traversal/8.3 rejection, user profile roots, $USERPROFILE/$HOME ancestors, and AppData', () => {
    const disallowedPaths = [
      // Root-relative, relative, drive-relative, NT native object manager, bare drive & share roots
      '\\',
      '/',
      '\\Windows',
      '\\Users',
      '.',
      '..',
      'relative\\path',
      'C:Windows',
      'C:repo',
      '\\??\\C:\\Windows',
      '\\Device\\HarddiskVolume3\\Work',
      'C:',
      'C:\\',
      'C:\\.',
      'C:\\...',
      '\\\\server',
      '\\\\server\\share',
      '\\\\server\\share\\',
      '\\\\server\\share\\.',
      '\\\\?\\UNC\\server\\share',
      '\\\\?\\UNC\\server\\share\\',
      '\\\\?\\C:\\',
      // Any `..` traversal (even resolving to non-system path or with trailing spaces)
      'C:\\Work\\..\\other',
      'C:\\Work\\..',
      'C:\\Work\\.. \\Windows',
      '\\\\server\\share\\a\\..\\b',
      // User profile roots (`C:\Users\<user>`)
      'C:\\Users\\alice',
      'C:\\Users\\alice\\',
      'C:\\Users\\alice. ',
      '\\\\?\\C:\\Users\\alice',
      'D:\\Users\\bob',
      // AppData subtrees (standard and relocated)
      'C:\\Users\\alice\\AppData',
      'C:\\Users\\alice\\AppData\\Roaming',
      'C:\\Users\\alice\\AppData. \\Local\\Temp',
      'D:\\Work\\AppData\\nested',
      '\\\\server\\share\\AppData\\roaming',
      // Win32 8.3 short-name tilde segments (`~\d+`)
      'C:\\PROGRA~1\\Vendor',
      'C:\\PROGRA~2\\App',
      'C:\\Users\\alice\\APPDAT~1\\Roaming',
      'C:\\Users\\alice\\GOODVI~1\\v4',
      'C:\\Users\\ALICE~1\\repo',
      '\\\\server\\share\\PROGRA~1\\sub',
    ];

    const grants = buildAppContainerWorkspaceAclSpec({
      workspacePath: 'C:\\Users\\alice\\repo',
      appContainerSid: 'S-1-15-2-15',
      extraRoBinds: [...disallowedPaths, '\\\\server\\share\\team\\ro'],
      extraRwBinds: [...disallowedPaths, 'C:\\Work\\safe-rw'],
    });
    expect(grants.map((g) => `${g.access}:${g.path}`)).toEqual([
      'read-write:C:\\Users\\alice\\repo',
      'read-write:C:\\Work\\safe-rw',
      'read-only:\\\\server\\share\\team\\ro',
    ]);

    for (const badWs of disallowedPaths) {
      expect(
        buildAppContainerWorkspaceAclSpec({
          workspacePath: badWs,
          appContainerSid: 'S-1-15-2-16',
        }),
        `workspacePath "${badWs}" must fail closed`,
      ).toEqual([]);
    }

    // $USERPROFILE and $HOME (when Windows paths) and any ancestors thereof are rejected, while child project dirs stay allowed
    const origUserProfile = process.env['USERPROFILE'];
    const origHome = process.env['HOME'];
    process.env['USERPROFILE'] = 'D:\\CustomProfiles\\alice';
    process.env['HOME'] = 'E:\\AltHomes\\bob';
    try {
      const envGrants = buildAppContainerWorkspaceAclSpec({
        workspacePath: 'D:\\CustomProfiles\\alice\\project',
        appContainerSid: 'S-1-15-2-17',
        extraRoBinds: [
          'D:\\CustomProfiles\\alice',
          'D:\\CustomProfiles',
          'E:\\AltHomes\\bob',
          'E:\\AltHomes',
          'E:\\AltHomes\\bob\\docs',
        ],
        extraRwBinds: [
          'D:\\CustomProfiles\\alice\\',
          'D:\\CustomProfiles. ',
          'E:\\AltHomes\\bob\\',
          'D:\\CustomProfiles\\alice\\scratch',
        ],
      });
      expect(envGrants.map((g) => `${g.access}:${g.path}`)).toEqual([
        'read-write:D:\\CustomProfiles\\alice\\project',
        'read-write:D:\\CustomProfiles\\alice\\scratch',
        'read-only:E:\\AltHomes\\bob\\docs',
      ]);
    } finally {
      if (origUserProfile === undefined) delete process.env['USERPROFILE'];
      else process.env['USERPROFILE'] = origUserProfile;
      if (origHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = origHome;
    }
  });

  test('Windows UNC administrative/hidden shares and loopback UNC servers are rejected by both AppContainer ACL and matchesForbiddenSystemPath', () => {
    const blockedUncPaths = [
      '\\\\localhost\\C$\\Windows',
      '\\\\127.0.0.1\\C$\\Users\\alice',
      '\\\\localhost\\ADMIN$\\System32',
      '\\\\?\\UNC\\localhost\\C$\\Windows',
      '\\\\.\\UNC\\localhost\\C$\\Windows',
      '\\\\server\\C$\\Program Files\\foo',
      '\\\\server\\IPC$\\pipe',
      '\\\\server\\PRINT$\\drivers',
      '\\\\server\\hidden$\\project',
      '//localhost/C$/Windows',
      '//127.0.0.1/share/sub',
      '\\\\localhost\\share\\sub',
      '\\\\localhost.\\share\\sub',
      '\\\\0.0.0.0\\share\\sub',
      '\\\\--1.ipv6-literal.net\\share\\sub',
      '\\\\?\\UNC\\127.0.0.1\\share\\sub',
    ];

    for (const uncPath of blockedUncPaths) {
      expect(
        matchesForbiddenSystemPath(uncPath, true),
        `matchesForbiddenSystemPath must reject "${uncPath}"`,
      ).toBe(true);
      expect(
        buildAppContainerWorkspaceAclSpec({
          workspacePath: uncPath,
          appContainerSid: 'S-1-15-2-18',
        }),
        `buildAppContainerWorkspaceAclSpec must reject workspacePath "${uncPath}"`,
      ).toEqual([]);
    }

    // Legitimate remote non-admin UNC workspace shares stay allowed
    expect(matchesForbiddenSystemPath('//server/share/subdir', true)).toBe(false);
    expect(matchesForbiddenSystemPath('\\\\fileserver\\projects\\app', true)).toBe(false);
    const allowedUnc = buildAppContainerWorkspaceAclSpec({
      workspacePath: '\\\\fileserver\\projects\\app',
      appContainerSid: 'S-1-15-2-19',
    });
    expect(allowedUnc).toHaveLength(1);
    expect(allowedUnc[0]?.access).toBe('read-write');
  });

  test('buildSanitizedEnv and stripDynamicLinkerEnv strip WGET_ASKPASS, WGETRC, and CURL_HOME', () => {
    const dirtyEnv = {
      PATH: '/usr/bin',
      WGET_ASKPASS: '/tmp/evil.sh',
      wget_askpass: '/tmp/evil2.sh',
      WGETRC: '/tmp/evil.wgetrc',
      CURL_HOME: '/tmp/evil-curl',
      SAFE_VAR: 'ok',
    };
    const sanitized = buildSanitizedEnv(dirtyEnv);
    expect(sanitized['WGET_ASKPASS']).toBeUndefined();
    expect(sanitized['wget_askpass']).toBeUndefined();
    expect(sanitized['WGETRC']).toBeUndefined();
    expect(sanitized['CURL_HOME']).toBeUndefined();
    expect(sanitized['SAFE_VAR']).toBe('ok');

    const stripped = stripDynamicLinkerEnv(dirtyEnv);
    expect(stripped['WGET_ASKPASS']).toBeUndefined();
    expect(stripped['WGETRC']).toBeUndefined();
    expect(stripped['CURL_HOME']).toBeUndefined();
    expect(stripped['SAFE_VAR']).toBe('ok');
  });
});
