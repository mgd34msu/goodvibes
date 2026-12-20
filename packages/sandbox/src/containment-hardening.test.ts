import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { ancestorChain } from './fs-safety.ts';
import {
  buildLandlockWrappedCommand,
  buildSanitizedEnv,
  buildSeatbeltProfile,
  chmodPrivateFile,
  ContainmentUnavailableError,
  createContainedKeychainRunner,
  DANGEROUS_INJECTION_ENV_KEYS,
  detectBubblewrapPath,
  detectContainmentCapabilities,
  detectLandlockBackend,
  discoverLocalOpenAiRuntimes,
  discoverOpenAiModels,
  ensurePrivateDir,
  runContained,
  spawnContainedProcess,
  stripDynamicLinkerEnv,
  wrapContainedCommand,
  writeFileAtomic,
  type ContainedProcessOptions,
} from './index.ts';

describe('Section 10 sandbox hardening: secret env scrubbing, bwrap --cap-drop ALL, and tightened Seatbelt SBPL', () => {
  test('spawnContainedProcess strips ambient secret env vars by default and honors allowSecretEnvKeys', async () => {
    const work = mkdtempSync(join(tmpdir(), 'gv-sb-secret-'));
    try {
      const probeScript =
        'console.log(JSON.stringify({' +
        'openai: process.env.OPENAI_API_KEY ?? null,' +
        'gh: process.env.GITHUB_TOKEN ?? null,' +
        'aws: process.env.AWS_SECRET_ACCESS_KEY ?? null,' +
        'db: process.env.DATABASE_PASSWORD ?? null,' +
        'appSecret: process.env.MY_APP_SECRET ?? null,' +
        'ld: process.env.LD_PRELOAD ?? null,' +
        'safe: process.env.SAFE_APP_ENV ?? null' +
        '}))';

      const injectedEnv: Record<string, string | undefined> = {
        PATH: process.env['PATH'],
        HOME: process.env['HOME'],
        OPENAI_API_KEY: 'placeholder-openai-key',
        GITHUB_TOKEN: 'placeholder-gh-token',
        AWS_SECRET_ACCESS_KEY: 'placeholder-aws-secret',
        DATABASE_PASSWORD: 'placeholder-db-password',
        MY_APP_SECRET: 'placeholder-app-secret',
        LD_PRELOAD: '/tmp/evil.so',
        SAFE_APP_ENV: 'visible-value',
      };

      // Default: all ambient secret keys and injection keys stripped
      const procDefault = spawnContainedProcess([process.execPath, '-e', probeScript], {
        cwd: work,
        env: injectedEnv,
        stdin: 'ignore',
      });
      const defaultOut = await new Response(procDefault.stdout!).text();
      expect(await procDefault.exited).toBe(0);
      expect(JSON.parse(defaultOut.trim())).toEqual({
        openai: null,
        gh: null,
        aws: null,
        db: null,
        appSecret: null,
        ld: null,
        safe: 'visible-value',
      });

      // Explicit allowlist: ONLY allowlisted secret key passes through; others & LD_PRELOAD remain stripped
      const procAllow = spawnContainedProcess([process.execPath, '-e', probeScript], {
        cwd: work,
        env: injectedEnv,
        allowSecretEnvKeys: ['OPENAI_API_KEY'],
        stdin: 'ignore',
      });
      const allowOut = await new Response(procAllow.stdout!).text();
      expect(await procAllow.exited).toBe(0);
      expect(JSON.parse(allowOut.trim())).toEqual({
        openai: 'placeholder-openai-key',
        gh: null,
        aws: null,
        db: null,
        appSecret: null,
        ld: null,
        safe: 'visible-value',
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('Linux bwrap drops all capabilities (--cap-drop ALL) and executes cleanly with zero CapEff', async () => {
    const bwrap = detectBubblewrapPath();
    if (!bwrap) return;

    const work = mkdtempSync(join(tmpdir(), 'gv-sb-capdrop-'));
    try {
      const wrapped = wrapContainedCommand(['true'], {
        cwd: work,
        useBubblewrap: true,
        boundary: 'required',
      });
      expect(wrapped.sandboxBackend).toBe('bwrap');
      const capIdx = wrapped.cmd.indexOf('--cap-drop');
      expect(capIdx).toBeGreaterThan(0);
      expect(wrapped.cmd[capIdx + 1]).toBe('ALL');

      const res = await runContained(['sh', '-c', 'grep ^CapEff: /proc/self/status'], {
        cwd: work,
        workspaceRoot: work,
        useBubblewrap: true,
        boundary: 'required',
      });
      expect(res.exitCode).toBe(0);
      expect(res.sandboxBackend).toBe('bwrap');
      expect(res.stdout.trim()).toMatch(/^CapEff:\s*0+$/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('buildSeatbeltProfile scopes signals and process-info to same-sandbox and denies sudoers/root paths', () => {
    const profile = buildSeatbeltProfile('/tmp/work', true, '/Users/alice', '/tmp/gv-sb-test');
    expect(profile).toContain('(deny default)');
    expect(profile).toContain('(allow process-exec)');
    expect(profile).toContain('(allow process-fork)');
    expect(profile).toContain('(allow process-info* (target same-sandbox))');
    expect(profile).toContain('(allow signal (target same-sandbox))');
    expect(profile).not.toContain('(allow process*)');
    expect(profile).not.toMatch(/^\(allow signal\)$/m);
    expect(profile).toContain('(literal "/etc/sudoers")');
    expect(profile).toContain('(subpath "/var/root")');
    expect(profile).toContain('(deny network*)');
  });

  test('createContainedKeychainRunner enforces strict executable allowlist and pipes secrets only over stdin', async () => {
    const runner = createContainedKeychainRunner();

    // Disallowed executables and path-qualified spoofs MUST be rejected before spawn
    await expect(runner([])).rejects.toThrow('non-empty argv');
    await expect(runner(['sh', '-c', 'echo hi'])).rejects.toThrow('disallowed keychain executable');
    await expect(runner(['/usr/bin/security', 'find-generic-password'])).rejects.toThrow('disallowed keychain executable');
    await expect(runner(['../secret-tool', 'lookup'])).rejects.toThrow('disallowed keychain executable');
    await expect(runner(['cmd.exe', '/c', 'dir'])).rejects.toThrow('disallowed keychain executable');

    // Verify stdin piping, host-allowed sandboxPolicy, zero secret in argv, and bounded output capture
    const work = mkdtempSync(join(tmpdir(), 'gv-sb-kc-runner-'));
    try {
      let capturedArgv: readonly string[] = [];
      let capturedOpts: ContainedProcessOptions | undefined;
      const secretPayload = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

      const pipedRunner = createContainedKeychainRunner({
        cwd: work,
        maxOutputBytes: 4 * 1024,
        spawnImpl: (argv, opts) => {
          capturedArgv = argv;
          capturedOpts = opts;
          return spawnContainedProcess(
            [
              process.execPath,
              '-e',
              'const text = await new Response(Bun.stdin.stream()).text(); console.log("READ:" + text.trim()); console.error("ERR_OK");',
            ],
            opts,
          );
        },
      });

      const res = await pipedRunner(
        ['secret-tool', 'store', '--label=GoodVibes', 'application', 'goodvibes', 'kind', 'vault-master-key'],
        { stdin: `${secretPayload}\n`, env: { PATH: process.env['PATH'], DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus' } },
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe(`READ:${secretPayload}`);
      expect(res.stderr.trim()).toBe('ERR_OK');
      expect(capturedArgv.join(' ')).not.toContain(secretPayload);
      expect(capturedOpts?.sandboxPolicy).toBe('host');
      expect(capturedOpts?.boundary).toBe('host-allowed');
      expect(capturedOpts?.stdin).toBe('pipe');
      expect(capturedOpts?.stdout).toBe('pipe');
      expect(capturedOpts?.stderr).toBe('pipe');

      // Missing binary ENOENT maps cleanly to exitCode 127 (classified as unavailable by os-keychain)
      const missingRunner = createContainedKeychainRunner({
        cwd: work,
        spawnImpl: () => {
          const err = new Error('ENOENT: secret-tool not found') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        },
      });
      const missingRes = await missingRunner(['secret-tool', 'lookup', 'application', 'goodvibes']);
      expect(missingRes.exitCode).toBe(127);
      expect(missingRes.stderr).toContain('ENOENT');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('detectContainmentCapabilities reports host posture without spawning and spawnContainedProcess surfaces containment status', async () => {
    // Live host probe
    const live = detectContainmentCapabilities();
    expect(live.platform).toBe(process.platform);
    expect(typeof live.landlockSupported).toBe('boolean');
    expect(typeof live.available).toBe('boolean');
    expect(['bwrap', 'seatbelt', 'landlock', 'none']).toContain(live.preferredBackend);

    // Simulated Linux host with bwrap + Landlock in /sys/kernel/security/lsm
    const linuxFull = detectContainmentCapabilities({
      platform: 'linux',
      which: (bin) => (bin === 'bwrap' ? '/usr/bin/bwrap' : null),
      fileExists: (p) => p === '/usr/bin/bwrap',
      readFile: (p) => {
        if (p === '/sys/kernel/security/lsm') return 'lockdown,capability,landlock,yama';
        if (p === '/proc/sys/kernel/unprivileged_userns_clone') return '1\n';
        return null;
      },
    });
    expect(linuxFull).toEqual({
      platform: 'linux',
      bubblewrapPath: '/usr/bin/bwrap',
      seatbeltPath: null,
      landlockSupported: true,
      available: true,
      preferredBackend: 'bwrap',
    });

    // Simulated Linux host with userns disabled -> unavailable with explicit reason
    const linuxNoUserns = detectContainmentCapabilities({
      platform: 'linux',
      which: (bin) => (bin === 'bwrap' ? '/usr/bin/bwrap' : null),
      fileExists: (p) => p === '/usr/bin/bwrap',
      readFile: (p) => {
        if (p === '/sys/kernel/security/lsm') return 'capability,yama';
        if (p === '/proc/sys/kernel/unprivileged_userns_clone') return '0\n';
        return null;
      },
    });
    expect(linuxNoUserns.available).toBe(false);
    expect(linuxNoUserns.bubblewrapPath).toBeNull();
    expect(linuxNoUserns.landlockSupported).toBe(false);
    expect(linuxNoUserns.unavailableReason).toContain('unprivileged user namespaces');

    // Simulated Linux host with /sys/kernel/security/lsm unreadable -> /proc/self/status + kernel >= 5.13 fallback
    const linuxKernelFallback = detectContainmentCapabilities({
      platform: 'linux',
      which: () => null,
      fileExists: () => false,
      readFile: (p) => (p === '/proc/self/status' ? 'NoNewPrivs:\t0\n' : null),
      kernelRelease: '6.8.12-generic',
    });
    expect(linuxKernelFallback.available).toBe(false);
    expect(linuxKernelFallback.landlockSupported).toBe(true);
    expect(linuxKernelFallback.unavailableReason).toContain('bwrap');

    // Simulated macOS host with Seatbelt
    const macCaps = detectContainmentCapabilities({
      platform: 'darwin',
      fileExists: (p) => p === '/usr/bin/sandbox-exec',
    });
    expect(macCaps.available).toBe(true);
    expect(macCaps.seatbeltPath).toBe('/usr/bin/sandbox-exec');
    expect(macCaps.preferredBackend).toBe('seatbelt');
    expect(macCaps.landlockSupported).toBe(false);

    // Simulated Windows host -> unavailable
    const winCaps = detectContainmentCapabilities({ platform: 'win32' });
    expect(winCaps.available).toBe(false);
    expect(winCaps.preferredBackend).toBe('none');
    expect(winCaps.unavailableReason).toContain('win32');

    // spawnContainedProcess clearly surfaces containmentStatus ('host' vs 'active'/'unavailable') and enforces boundary: 'required'
    const work = mkdtempSync(join(tmpdir(), 'gv-sb-posture-'));
    try {
      expect(() =>
        spawnContainedProcess([process.execPath, '-e', 'process.exit(0)'], {
          cwd: work,
          sandboxPolicy: 'host',
          boundary: 'required',
          stdin: 'ignore',
        }),
      ).toThrow(ContainmentUnavailableError);

      const hostProc = spawnContainedProcess([process.execPath, '-e', 'process.exit(0)'], {
        cwd: work,
        sandboxPolicy: 'host',
        stdin: 'ignore',
      });
      expect(hostProc.containmentStatus).toBe('host');
      expect(hostProc.containmentWarning).toBeUndefined();
      expect(await hostProc.exited).toBe(0);

      const containProc = spawnContainedProcess([process.execPath, '-e', 'process.exit(0)'], {
        cwd: work,
        sandboxPolicy: 'contain',
        stdin: 'ignore',
      });
      if (containProc.sandboxBackend === 'none') {
        expect(containProc.containmentStatus).toBe('unavailable');
        expect(containProc.containmentWarning).toContain('unavailable');
      } else {
        expect(containProc.containmentStatus).toBe('active');
        expect(containProc.containmentWarning).toBeUndefined();
      }
      expect(await containProc.exited).toBe(0);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('bwrap covers symlinked dotfiles and relocated credentials whose resolved targets live inside cwd or extra binds', async () => {
    const bwrap = detectBubblewrapPath();
    if (!bwrap) return;

    const root = mkdtempSync(join(tmpdir(), 'gv-sb-symlink-bwrap-'));
    const realRoot = realpathSync(root);
    const fakeHome = join(realRoot, 'home');
    const dotfiles = join(fakeHome, 'dotfiles');
    const project = join(fakeHome, 'project');
    const prevHome = process.env['HOME'];
    const prevKube = process.env['KUBECONFIG'];
    try {
      mkdirSync(join(dotfiles, 'ssh'), { recursive: true });
      mkdirSync(join(dotfiles, 'config', 'gh'), { recursive: true });
      mkdirSync(join(dotfiles, 'config', 'nvim'), { recursive: true });
      mkdirSync(project, { recursive: true });
      writeFileSync(join(dotfiles, 'bashrc'), '# host bashrc\n');
      writeFileSync(join(dotfiles, 'ssh', 'id_ed25519'), 'PRIVATE_SSH_KEY_MATERIAL\n');
      writeFileSync(join(dotfiles, 'config', 'gh', 'hosts.yml'), 'oauth_token: secret\n');
      writeFileSync(join(dotfiles, 'config', 'nvim', 'init.lua'), '-- benign nvim\n');
      writeFileSync(join(project, 'kube.yaml'), 'client-key-data: secret\n');

      // Dotfiles manager symlinks from fake $HOME into ~/dotfiles and ~/project
      symlinkSync(join(dotfiles, 'bashrc'), join(fakeHome, '.bashrc'));
      symlinkSync(join(dotfiles, 'ssh'), join(fakeHome, '.ssh'));
      symlinkSync(join(dotfiles, 'config'), join(fakeHome, '.config'));
      symlinkSync(join(project, 'kube.yaml'), join(fakeHome, 'kube-link'));

      process.env['HOME'] = fakeHome;
      process.env['KUBECONFIG'] = join(fakeHome, 'kube-link');

      const wrappedDotfiles = wrapContainedCommand(['/bin/true'], {
        cwd: dotfiles,
        useBubblewrap: true,
        boundary: 'required',
      });
      expect(wrappedDotfiles.sandboxBackend).toBe('bwrap');
      const cmdStr = wrappedDotfiles.cmd.join(' ');
      expect(cmdStr).toContain(`--ro-bind /dev/null ${join(dotfiles, 'bashrc')}`);
      expect(cmdStr).toContain(`--tmpfs ${join(dotfiles, 'ssh')}`);
      expect(cmdStr).toContain(`--tmpfs ${join(dotfiles, 'config')}`);
      expect(cmdStr).toContain(`--tmpfs ${join(dotfiles, 'config', 'gh')}`);

      const wrappedProject = wrapContainedCommand(['/bin/true'], {
        cwd: project,
        useBubblewrap: true,
        boundary: 'required',
      });
      expect(wrappedProject.cmd.join(' ')).toContain(`--ro-bind /dev/null ${join(project, 'kube.yaml')}`);

      // Live bwrap execution proof: secrets are hidden/unwritable, parent rename is blocked (EBUSY),
      // and benign sibling files remain readable.
      const liveCheck = wrapContainedCommand(
        [
          '/bin/sh',
          '-c',
          [
            `test ! -f "${join(dotfiles, 'ssh', 'id_ed25519')}"`,
            `test ! -f "${join(dotfiles, 'config', 'gh', 'hosts.yml')}"`,
            `test ! -s "${join(dotfiles, 'bashrc')}"`,
            `! (echo pwn >> "${join(dotfiles, 'bashrc')}" 2>/dev/null)`,
            `! mv "${join(dotfiles, 'config')}" "${join(dotfiles, 'config.moved')}" 2>/dev/null`,
            `grep -q "benign nvim" "${join(dotfiles, 'config', 'nvim', 'init.lua')}"`,
            'echo LIVE_BWRAP_OK',
          ].join(' && '),
        ],
        {
          cwd: dotfiles,
          useBubblewrap: true,
          boundary: 'required',
        },
      );
      const proc = Bun.spawn(liveCheck.cmd, { cwd: dotfiles, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      expect(exitCode).toBe(0);
      expect(stdout.trim()).toBe('LIVE_BWRAP_OK');

      const liveKube = wrapContainedCommand(
        [
          '/bin/sh',
          '-c',
          `test ! -s "${join(project, 'kube.yaml')}" && ! (echo pwn >> "${join(project, 'kube.yaml')}" 2>/dev/null) && echo KUBE_OK`,
        ],
        {
          cwd: project,
          useBubblewrap: true,
          boundary: 'required',
        },
      );
      const kubeProc = Bun.spawn(liveKube.cmd, { cwd: project, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [kubeOut, kubeCode] = await Promise.all([new Response(kubeProc.stdout).text(), kubeProc.exited]);
      expect(kubeCode).toBe(0);
      expect(kubeOut.trim()).toBe('KUBE_OK');
    } finally {
      if (prevHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = prevHome;
      if (prevKube === undefined) delete process.env['KUBECONFIG'];
      else process.env['KUBECONFIG'] = prevKube;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Seatbelt profile denies file-write-unlink on intermediate parent directories of multi-segment denied paths', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'gv-sb-seatbelt-anc-'));
    const realFakeHome = realpathSync(fakeHome);
    const dotfiles = join(realFakeHome, 'dotfiles');
    try {
      mkdirSync(join(dotfiles, 'config', 'gh'), { recursive: true });
      symlinkSync(join(dotfiles, 'config'), join(realFakeHome, '.config'));

      // 1. cwd === $HOME: intermediate ancestors ~/.config, ~/.cargo, ~/.local, ~/Library, ~/Library/Application Support
      //    plus resolved symlink ancestors ~/dotfiles and ~/dotfiles/config must deny file-write-unlink
      const homeProfile = buildSeatbeltProfile(realFakeHome, true, realFakeHome);
      expect(homeProfile).toContain(`(deny file-write-unlink (literal "${join(realFakeHome, '.config')}"))`);
      expect(homeProfile).toContain(`(deny file-write-unlink (literal "${join(realFakeHome, '.cargo')}"))`);
      expect(homeProfile).toContain(`(deny file-write-unlink (literal "${join(realFakeHome, '.local')}"))`);
      expect(homeProfile).toContain(`(deny file-write-unlink (literal "${join(realFakeHome, 'Library')}"))`);
      expect(homeProfile).toContain(`(deny file-write-unlink (literal "${join(realFakeHome, 'Library', 'Application Support')}"))`);
      expect(homeProfile).toContain(`(deny file-write-unlink (literal "${join(dotfiles, 'config')}"))`);
      expect(homeProfile).toContain(`(deny file-write-unlink (literal "${dotfiles}"))`);

      // Ancestor unlink deny rules must appear AFTER (allow file-write* ...) because SBPL is last-matching-rule-wins
      const writeAllowIdx = homeProfile.indexOf('(allow file-write*');
      const configUnlinkIdx = homeProfile.indexOf(`(deny file-write-unlink (literal "${join(realFakeHome, '.config')}"))`);
      expect(writeAllowIdx).toBeGreaterThan(0);
      expect(configUnlinkIdx).toBeGreaterThan(writeAllowIdx);

      // 2. cwd === ~/dotfiles: resolved symlinked ancestor ~/dotfiles/config strictly inside cwd denies file-write-unlink
      const dotfilesProfile = buildSeatbeltProfile(dotfiles, true, realFakeHome);
      expect(dotfilesProfile).toContain(`(deny file-write-unlink (literal "${join(dotfiles, 'config')}"))`);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test('Landlock omits /dev root (blocking /dev/shm) and emits zero Python 3.14+ DeprecationWarning on stderr', async () => {
    const landlock = detectLandlockBackend();
    if (!landlock) return;

    const work = mkdtempSync(join(tmpdir(), 'gv-sb-landlock-dev-'));
    try {
      const wrapped = buildLandlockWrappedCommand(
        [
          landlock.python3Path,
          '-c',
          [
            'import os',
            'assert len(open("/dev/urandom", "rb").read(4)) == 4',
            'open("/dev/null", "wb").write(b"ok")',
            'try:',
            '    os.listdir("/dev/shm")',
            '    raise SystemExit(2)',
            'except PermissionError:',
            '    print("SHM_BLOCKED")',
          ].join('\n'),
        ],
        {
          python3Path: landlock.python3Path,
          abiVersion: landlock.abiVersion,
          cwd: work,
        },
      );
      const cfg = JSON.parse(wrapped[4]!) as { ro: string[]; rw: string[] };
      expect(cfg.ro).not.toContain('/dev');
      expect(cfg.ro).toContain('/dev/urandom');
      expect(cfg.ro).toContain('/dev/null');

      const proc = Bun.spawn(wrapped, {
        cwd: work,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(0);
      expect(stdout.trim()).toBe('SHM_BLOCKED');
      expect(stderr).not.toContain('DeprecationWarning');
      expect(stderr.trim()).toBe('');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('ensurePrivateDir enforces intermediate ancestor custody and writeFileAtomic fchmods before rename', () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'gv-sb-fs-safety-'));
    try {
      // 1. Existing world-writable intermediate ancestor must be refused before mkdirSync
      const wwParent = join(root, 'ww-parent');
      mkdirSync(wwParent, { mode: 0o777 });
      chmodSync(wwParent, 0o777);
      expect(() => ensurePrivateDir(join(wwParent, 'nested', 'state'))).toThrow(/writable/i);
      expect(existsSync(join(wwParent, 'nested'))).toBe(false);

      // 2. Dangling symlink intermediate ancestor must be refused before mkdirSync
      const danglingParent = join(root, 'dangling-parent');
      symlinkSync(join(root, 'missing-target'), danglingParent);
      expect(() => ensurePrivateDir(join(danglingParent, 'state'))).toThrow(/symlink/i);

      // 3. writeFileAtomic sets exact mode on fd prior to rename without following target symlinks
      const targetDir = join(root, 'atomic-dir');
      ensurePrivateDir(targetDir);
      const victim = join(targetDir, 'victim.txt');
      writeFileSync(victim, 'untouched', { mode: 0o644 });
      chmodSync(victim, 0o644);
      const linkTarget = join(targetDir, 'link.txt');
      symlinkSync(victim, linkTarget);

      writeFileAtomic(linkTarget, 'replaced-atomically', { mode: 0o600, ensurePrivateParent: false });
      // Symlink at linkTarget is atomically replaced by regular 0600 file; victim retains 0644
      expect(statSync(linkTarget).mode & 0o777).toBe(0o600);
      expect(statSync(victim).mode & 0o777).toBe(0o644);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('discoverOpenAiModels falls back from /v1/models to /models on non-JSON or null 200 OK responses', async () => {
    // 1. /v1/models returns 200 OK HTML, /models returns valid OpenAI model list
    const seenHtmlFallback: string[] = [];
    const modelsFromHtml = await discoverOpenAiModels('http://127.0.0.1:11434', {
      fetchImpl: async (input) => {
        const url = String(input);
        seenHtmlFallback.push(url);
        if (url.endsWith('/v1/models')) {
          return new Response('<html><body>not json</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response(JSON.stringify({ data: [null, { id: 'qwen-local' }, { id: 123 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(seenHtmlFallback).toEqual([
      'http://127.0.0.1:11434/v1/models',
      'http://127.0.0.1:11434/models',
    ]);
    expect(modelsFromHtml).toEqual(['qwen-local']);

    // 2. /v1/models returns 200 OK JSON `null`, /models returns valid models array
    const seenNullFallback: string[] = [];
    const modelsFromNull = await discoverOpenAiModels('http://127.0.0.1:11434', {
      fetchImpl: async (input) => {
        const url = String(input);
        seenNullFallback.push(url);
        if (url.endsWith('/v1/models')) {
          return new Response('null', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ models: [{ name: 'llama-local' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(seenNullFallback).toEqual([
      'http://127.0.0.1:11434/v1/models',
      'http://127.0.0.1:11434/models',
    ]);
    expect(modelsFromNull).toEqual(['llama-local']);
  });

  test('cwd = $HOME blocks host-persistence writes to ~/.config/git/config, ~/.cargo/config*, and absent dotfiles across Seatbelt, Landlock, and bwrap', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gv-sandbox-home-persist-')));
    const origHome = process.env['HOME'];
    const origXdg = process.env['XDG_CONFIG_HOME'];
    const origCargoHome = process.env['CARGO_HOME'];
    const origGitGlobal = process.env['GIT_CONFIG_GLOBAL'];
    try {
      const fakeHome = join(dir, 'home');
      const cargoDir = join(fakeHome, '.cargo');
      const xdgCfg = join(fakeHome, 'custom-xdg');
      const customCargo = join(fakeHome, 'custom-cargo');
      const customGitCfg = join(fakeHome, 'custom-git-global');
      const workSubdir = join(fakeHome, 'project');
      mkdirSync(cargoDir, { recursive: true });
      mkdirSync(xdgCfg, { recursive: true });
      mkdirSync(customCargo, { recursive: true });
      mkdirSync(workSubdir, { recursive: true });
      // Existing host ~/.cargo/config.toml must stay readable while writes are denied
      writeFileSync(join(cargoDir, 'config.toml'), '[net]\ngit-fetch-with-cli = true\n', 'utf8');

      process.env['HOME'] = fakeHome;
      process.env['XDG_CONFIG_HOME'] = xdgCfg;
      process.env['CARGO_HOME'] = customCargo;
      process.env['GIT_CONFIG_GLOBAL'] = customGitCfg;

      // 1. macOS Seatbelt profile: denies ~/.config/git/config (read+write), write-denies ~/.cargo/config* (keeping read allow),
      //    and covers relocated XDG_CONFIG_HOME/git/config, GIT_CONFIG_GLOBAL, and CARGO_HOME/config*
      const sbpl = buildSeatbeltProfile(fakeHome, true, fakeHome, join(dir, 'tmp'));
      expect(sbpl).toContain(`(deny file-write* (subpath "${join(fakeHome, '.config/git/config')}") (literal "${join(fakeHome, '.config/git/config')}"))`);
      expect(sbpl).toContain(`(deny file-read* (subpath "${join(fakeHome, '.config/git/config')}") (literal "${join(fakeHome, '.config/git/config')}"))`);
      expect(sbpl).toContain(`(deny file-write* (subpath "${join(fakeHome, '.cargo/config.toml')}") (literal "${join(fakeHome, '.cargo/config.toml')}"))`);
      expect(sbpl).toContain(`(deny file-write* (subpath "${join(fakeHome, '.cargo/config')}") (literal "${join(fakeHome, '.cargo/config')}"))`);
      expect(sbpl).not.toContain(`(deny file-read* (subpath "${join(fakeHome, '.cargo/config.toml')}")`);
      expect(sbpl).toContain(`(deny file-write* (subpath "${join(xdgCfg, 'git/config')}") (literal "${join(xdgCfg, 'git/config')}"))`);
      expect(sbpl).toContain(`(deny file-write* (subpath "${customGitCfg}") (literal "${customGitCfg}"))`);
      expect(sbpl).toContain(`(deny file-write* (subpath "${join(customCargo, 'config.toml')}") (literal "${join(customCargo, 'config.toml')}"))`);
      expect(sbpl).toContain(`(deny file-write-unlink (literal "${customCargo}"))`);

      // 2. Linux Landlock: excludes ~/.cargo, customCargo, and customGitCfg from rwSet when cwd = $HOME or cwd = ~/.cargo
      const llHome = buildLandlockWrappedCommand(['/bin/true'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 4,
        cwd: fakeHome,
        homeDir: fakeHome,
        privateTmpDir: join(dir, 'tmp'),
      });
      const llHomeCfg = JSON.parse(llHome[4]!) as { ro: string[]; rw: string[] };
      expect(llHomeCfg.rw).not.toContain(cargoDir);
      expect(llHomeCfg.rw).not.toContain(customCargo);
      expect(llHomeCfg.rw).not.toContain(xdgCfg);
      expect(llHomeCfg.rw).toContain(workSubdir);

      const llCargo = buildLandlockWrappedCommand(['/bin/true'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 4,
        cwd: cargoDir,
        homeDir: fakeHome,
        privateTmpDir: join(dir, 'tmp'),
      });
      const llCargoCfg = JSON.parse(llCargo[4]!) as { ro: string[]; rw: string[] };
      expect(llCargoCfg.rw).not.toContain(cargoDir);
      expect(llCargoCfg.rw).not.toContain(join(cargoDir, 'config.toml'));

      // 3. Linux bwrap: covers ~/.config/git/config, ~/.cargo/config*, and absent dotfiles (.yarnrc.yml, .cargo/credentials.toml, .gem/credentials, .config/hub, .local/share/keyrings)
      if (detectBubblewrapPath() !== null) {
        const wrapped = wrapContainedCommand(['/bin/sh', '-c', 'true'], { cwd: fakeHome, useBubblewrap: true });
        for (const covered of [
          join(fakeHome, '.config/git/config'),
          join(fakeHome, '.config/git/credentials'),
          join(fakeHome, '.config/hub'),
          join(fakeHome, '.cargo/config.toml'),
          join(fakeHome, '.cargo/config'),
          join(fakeHome, '.cargo/credentials.toml'),
          join(fakeHome, '.yarnrc'),
          join(fakeHome, '.yarnrc.yml'),
          join(fakeHome, '.gem/credentials'),
          join(fakeHome, '.local/share/keyrings'),
          join(xdgCfg, 'git/config'),
          join(customCargo, 'config.toml'),
          customGitCfg,
        ]) {
          expect(wrapped.cmd).toContain(covered);
        }

        // Live bwrap proof: existing ~/.cargo/config.toml stays readable while writes to it and absent persistence targets fail closed
        const liveRes = await runContained(
          [
            '/bin/sh',
            '-c',
            [
              'cat .cargo/config.toml >/dev/null 2>&1; r_read=$?',
              'echo "[build]" >> .cargo/config.toml 2>/dev/null; r_cargo_w=$?',
              'mkdir -p .config/git 2>/dev/null; echo "[core]" > .config/git/config 2>/dev/null; r_git_w=$?',
              'echo "yarnPath: evil" > .yarnrc.yml 2>/dev/null; r_yarn_w=$?',
              'echo "tok" > .cargo/credentials.toml 2>/dev/null; r_ccred_w=$?',
              'echo "ok" > project/safe.txt 2>/dev/null; r_safe=$?',
              'printf "%s,%s,%s,%s,%s,%s" "$r_read" "$r_cargo_w" "$r_git_w" "$r_yarn_w" "$r_ccred_w" "$r_safe"',
            ].join('; '),
          ],
          { cwd: fakeHome, useBubblewrap: true },
        );
        expect(liveRes.sandboxedWithBwrap).toBe(true);
        expect(liveRes.stdout).toMatch(/^0,[1-9],[1-9],[1-9],[1-9],0$/);
        expect(readFileSync(join(cargoDir, 'config.toml'), 'utf8')).toBe('[net]\ngit-fetch-with-cli = true\n');
        expect(existsSync(join(fakeHome, '.config/git/config'))).toBe(false);
        expect(existsSync(join(fakeHome, '.yarnrc.yml'))).toBe(false);
        expect(existsSync(join(cargoDir, 'credentials.toml'))).toBe(false);
        expect(readFileSync(join(workSubdir, 'safe.txt'), 'utf8').trim()).toBe('ok');
      }
    } finally {
      if (origHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = origHome;
      if (origXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
      else process.env['XDG_CONFIG_HOME'] = origXdg;
      if (origCargoHome === undefined) delete process.env['CARGO_HOME'];
      else process.env['CARGO_HOME'] = origCargoHome;
      if (origGitGlobal === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
      else process.env['GIT_CONFIG_GLOBAL'] = origGitGlobal;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bwrap overlay rejects symlinked ancestors pointing to sensitive or out-of-workspace dirs', async () => {
    if (detectBubblewrapPath() === null) return;
    const dir = mkdtempSync(join(tmpdir(), 'gv-sandbox-overlay-symlink-'));
    const origHome = process.env['HOME'];
    try {
      const fakeHome = join(dir, 'home');
      const gvV4 = join(fakeHome, '.goodvibes', 'v4');
      const sshDir = join(fakeHome, '.ssh');
      const outsideDir = join(dir, 'outside-secret');
      mkdirSync(gvV4, { recursive: true });
      mkdirSync(sshDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(gvV4, 'daemon.db'), 'sensitive-db', 'utf8');
      writeFileSync(join(sshDir, 'id_ed25519'), 'sensitive-ssh', 'utf8');
      writeFileSync(join(outsideDir, 'outside.txt'), 'outside-secret', 'utf8');

      // Symlink sensitive-spec ancestor dirs to ~/.goodvibes/v4, ~/.ssh, and an outside dir
      symlinkSync(gvV4, join(fakeHome, 'Library'));
      symlinkSync(sshDir, join(fakeHome, '.cache'));
      symlinkSync(outsideDir, join(fakeHome, '.config'));

      process.env['HOME'] = fakeHome;
      const wrapped = wrapContainedCommand(['/bin/sh', '-c', 'true'], { cwd: fakeHome, useBubblewrap: true });
      // None of the symlinked target children may appear in --bind arguments
      expect(wrapped.cmd).not.toContain(join(gvV4, 'daemon.db'));
      expect(wrapped.cmd).not.toContain(join(sshDir, 'id_ed25519'));
      expect(wrapped.cmd).not.toContain(join(outsideDir, 'outside.txt'));

      const liveRes = await runContained(
        [
          '/bin/sh',
          '-c',
          [
            'cat Library/daemon.db 2>/dev/null; r_gv=$?',
            'echo pwn > Library/daemon.db 2>/dev/null; r_gvw=$?',
            'cat .cache/id_ed25519 2>/dev/null; r_ssh=$?',
            'cat .config/outside.txt 2>/dev/null; r_out=$?',
            'printf "%s,%s,%s,%s" "$r_gv" "$r_gvw" "$r_ssh" "$r_out"',
          ].join('; '),
        ],
        { cwd: fakeHome, useBubblewrap: true },
      );
      expect(liveRes.sandboxedWithBwrap).toBe(true);
      expect(liveRes.stdout).toMatch(/^[1-9],[0-9],[1-9],[1-9]$/);
      // Host sensitive files must remain completely untouched
      expect(readFileSync(join(gvV4, 'daemon.db'), 'utf8')).toBe('sensitive-db');
      expect(readFileSync(join(sshDir, 'id_ed25519'), 'utf8')).toBe('sensitive-ssh');
      expect(readFileSync(join(outsideDir, 'outside.txt'), 'utf8')).toBe('outside-secret');
    } finally {
      if (origHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = origHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cwd = $HOME keeps executable toolchain and PATH directories read-only across Seatbelt, Landlock, and bwrap', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gv-sandbox-toolchains-ro-')));
    const origHome = process.env['HOME'];
    const origBunInstall = process.env['BUN_INSTALL'];
    const origRustup = process.env['RUSTUP_HOME'];
    const origCargoHome = process.env['CARGO_HOME'];
    try {
      const fakeHome = join(dir, 'home');
      const bunBin = join(fakeHome, '.bun', 'bin');
      const localBin = join(fakeHome, '.local', 'bin');
      const cargoBin = join(fakeHome, '.cargo', 'bin');
      const homeBin = join(fakeHome, 'bin');
      const relocatedBun = join(fakeHome, 'relocated-bun');
      const relocatedRustup = join(fakeHome, 'relocated-rustup');
      const relocatedCargo = join(fakeHome, 'relocated-cargo');
      const workSubdir = join(fakeHome, 'project');
      for (const d of [bunBin, localBin, cargoBin, homeBin, relocatedBun, relocatedRustup, join(relocatedCargo, 'bin'), workSubdir]) {
        mkdirSync(d, { recursive: true });
      }
      writeFileSync(join(bunBin, 'bun'), '#!/bin/sh\necho ok\n', 'utf8');
      writeFileSync(join(localBin, 'tool'), '#!/bin/sh\necho ok\n', 'utf8');
      writeFileSync(join(homeBin, 'cmd'), '#!/bin/sh\necho ok\n', 'utf8');

      process.env['HOME'] = fakeHome;
      process.env['BUN_INSTALL'] = relocatedBun;
      process.env['RUSTUP_HOME'] = relocatedRustup;
      process.env['CARGO_HOME'] = relocatedCargo;

      // 1. Seatbelt: write-denies all $HOME executable toolchain/bin dirs and relocated dirs, and refuses extraRwBinds into them
      const sbpl = buildSeatbeltProfile(fakeHome, true, fakeHome, join(dir, 'tmp'), {
        extraRwBinds: [join(fakeHome, '.bun'), join(fakeHome, '.local/bin'), homeBin],
      });
      for (const roTarget of [
        join(fakeHome, '.bun'),
        join(fakeHome, '.cargo/bin'),
        join(fakeHome, '.local/bin'),
        homeBin,
        relocatedBun,
        relocatedRustup,
        join(relocatedCargo, 'bin'),
      ]) {
        expect(sbpl).toContain(`(deny file-write* (subpath "${roTarget}") (literal "${roTarget}"))`);
      }

      // 2. Landlock: keeps toolchain dirs in roSet and strictly excludes them from rwSet
      const ll = buildLandlockWrappedCommand(['/bin/true'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 4,
        cwd: fakeHome,
        homeDir: fakeHome,
        privateTmpDir: join(dir, 'tmp'),
        extraRwBinds: [join(fakeHome, '.bun'), homeBin],
      });
      const llCfg = JSON.parse(ll[4]!) as { ro: string[]; rw: string[] };
      expect(llCfg.rw).not.toContain(join(fakeHome, '.bun'));
      expect(llCfg.rw).not.toContain(join(fakeHome, '.local'));
      expect(llCfg.rw).not.toContain(join(fakeHome, '.cargo'));
      expect(llCfg.rw).not.toContain(homeBin);
      expect(llCfg.rw).not.toContain(relocatedBun);
      expect(llCfg.rw).not.toContain(relocatedRustup);
      expect(llCfg.rw).toContain(workSubdir);
      expect(llCfg.ro).toContain(join(fakeHome, '.bun'));
      expect(llCfg.ro).toContain(localBin);
      expect(llCfg.ro).toContain(homeBin);

      // 3. Live bwrap proof: existing toolchain dirs stay readable while writes fail closed
      if (detectBubblewrapPath() !== null) {
        const liveRes = await runContained(
          [
            '/bin/sh',
            '-c',
            [
              'cat .bun/bin/bun >/dev/null 2>&1; r_bun_r=$?',
              'echo pwn > .bun/bin/bun 2>/dev/null; r_bun_w=$?',
              'echo pwn > .local/bin/evil 2>/dev/null; r_local_w=$?',
              'echo pwn > .cargo/bin/evil 2>/dev/null; r_cargo_w=$?',
              'echo pwn > bin/evil 2>/dev/null; r_bin_w=$?',
              'echo ok > project/ok.txt 2>/dev/null; r_proj_w=$?',
              'printf "%s,%s,%s,%s,%s,%s" "$r_bun_r" "$r_bun_w" "$r_local_w" "$r_cargo_w" "$r_bin_w" "$r_proj_w"',
            ].join('; '),
          ],
          { cwd: fakeHome, useBubblewrap: true },
        );
        expect(liveRes.sandboxedWithBwrap).toBe(true);
        expect(liveRes.stdout).toMatch(/^0,[1-9],[1-9],[1-9],[1-9],0$/);
        expect(readFileSync(join(bunBin, 'bun'), 'utf8')).toBe('#!/bin/sh\necho ok\n');
        expect(existsSync(join(localBin, 'evil'))).toBe(false);
        expect(existsSync(join(cargoBin, 'evil'))).toBe(false);
        expect(existsSync(join(homeBin, 'evil'))).toBe(false);
        expect(readFileSync(join(workSubdir, 'ok.txt'), 'utf8').trim()).toBe('ok');
      }
    } finally {
      if (origHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = origHome;
      if (origBunInstall === undefined) delete process.env['BUN_INSTALL'];
      else process.env['BUN_INSTALL'] = origBunInstall;
      if (origRustup === undefined) delete process.env['RUSTUP_HOME'];
      else process.env['RUSTUP_HOME'] = origRustup;
      if (origCargoHome === undefined) delete process.env['CARGO_HOME'];
      else process.env['CARGO_HOME'] = origCargoHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Seatbelt enforces case-insensitive system-root, GoodVibes-home, and other-user-home guards', () => {
    expect(() => buildSeatbeltProfile('/ETC/x/..', true, '/Users/alice', '/tmp/gv-sb-case')).toThrow(/system root/i);
    expect(() => buildSeatbeltProfile('/SYSTEM/Library', true, '/Users/alice', '/tmp/gv-sb-case')).toThrow(/system root/i);

    const profile = buildSeatbeltProfile('/Users/alice/proj', false, '/Users/alice', '/tmp/gv-sb-case', {
      extraRwBinds: [
        '/USERS/bob/x/..',
        '/Users/alice/.GoodVibes/v4',
        '/Users/alice/.SSH',
        '/Users/alice/.BUN',
        '/ETC/x/..',
      ],
      extraRoBinds: ['/USERS/bob/data', '/Users/alice/.GoodVibes/v4'],
    });
    expect(profile).not.toContain('/USERS/bob');
    expect(profile).not.toContain('/Users/alice/.GoodVibes/v4") (literal "/Users/alice/.GoodVibes/v4"))');
    expect(profile).not.toContain('(subpath "/USERS/bob")');
    expect(profile).not.toContain('(subpath "/Users/alice/.SSH")');
    expect(profile).not.toContain('(subpath "/Users/alice/.BUN")');
    expect(profile).not.toContain('(allow file-write* /Users/alice/proj');
  });

  test('code-injection and TLS override env vars are stripped by buildSanitizedEnv and stripDynamicLinkerEnv', () => {
    const dangerousVars: Record<string, string> = {
      OPENSSL_MODULES: '/tmp/evil-mod',
      RUSTC_WORKSPACE_WRAPPER: '/tmp/evil.sh',
      CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER: '/tmp/evil.sh',
      CARGO_BUILD_RUSTC: '/tmp/evil-rustc',
      CARGO_BUILD_RUSTDOC: '/tmp/evil-rustdoc',
      RUSTDOC: '/tmp/evil-rustdoc',
      RUSTDOCFLAGS: '--evil',
      CARGO_ENCODED_RUSTDOCFLAGS: '--evil',
      CARGO_HOME: '/tmp/evil-cargo',
      GOENV: '/tmp/evil.goenv',
      PHPRC: '/tmp/evil.ini',
      PHP_INI_SCAN_DIR: '/tmp/evil-ini.d',
      AWKPATH: '/tmp/evil-awk',
      AWKLIBPATH: '/tmp/evil-awklib',
      GEM_PATH: '/tmp/evil-gems',
      GEM_HOME: '/tmp/evil-gem-home',
      NODE_EXTRA_CA_CERTS: '/tmp/mitm-ca.pem',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
    };
    for (const key of Object.keys(dangerousVars)) {
      expect(DANGEROUS_INJECTION_ENV_KEYS.has(key)).toBe(true);
    }
    const stripped = stripDynamicLinkerEnv({ ...dangerousVars, SAFE_VAR: 'ok' });
    expect(stripped).toEqual({ SAFE_VAR: 'ok' });

    const sanitized = buildSanitizedEnv(
      { ...dangerousVars, SSL_CERT_FILE: '/tmp/mitm.pem', SSL_CERT_DIR: '/tmp/mitm-dir', SAFE_VAR: 'ok' },
      { SSL_CERT_FILE: '/tmp/mitm2.pem', GOENV: '/tmp/evil2.goenv' },
    );
    expect(sanitized).toEqual({ SAFE_VAR: 'ok' });

    // Explicit allowDangerousEnvKeys can still permit a trusted override
    const allowedOverride = buildSanitizedEnv(
      { SSL_CERT_FILE: '/tmp/ambient.pem' },
      { SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt' },
      [],
      ['SSL_CERT_FILE'],
    );
    expect(allowedOverride['SSL_CERT_FILE']).toBe('/etc/ssl/certs/ca-certificates.crt');
  });

  test('ensurePrivateDir creates nested directories safely step-by-step and chmodPrivateFile ignores directories and FIFOs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-sandbox-fssafety-'));
    try {
      const nested = join(dir, 'a', 'b', 'c');
      ensurePrivateDir(nested);
      expect((statSync(join(dir, 'a')).mode & 0o777)).toBe(0o700);
      expect((statSync(join(dir, 'a', 'b')).mode & 0o777)).toBe(0o700);
      expect((statSync(nested).mode & 0o777)).toBe(0o700);

      // chmodPrivateFile must NOT strip execute bit from a directory
      const subDir = join(dir, 'keep-dir-mode');
      mkdirSync(subDir, { mode: 0o755 });
      chmodSync(subDir, 0o755);
      chmodPrivateFile(subDir);
      expect(statSync(subDir).mode & 0o777).toBe(0o755);

      // chmodPrivateFile tightens a regular file to 0600
      const regFile = join(dir, 'secret.txt');
      writeFileSync(regFile, 'top-secret', { mode: 0o644 });
      chmodSync(regFile, 0o644);
      chmodPrivateFile(regFile);
      expect(statSync(regFile).mode & 0o777).toBe(0o600);

      // chmodPrivateFile must NOT block on a FIFO (O_NONBLOCK) and must NOT chmod it
      if (process.platform === 'linux') {
        const mkfifoBin = Bun.which('mkfifo');
        if (mkfifoBin) {
          const fifoPath = join(dir, 'test.fifo');
          const res = Bun.spawnSync([mkfifoBin, '-m', '644', fifoPath]);
          if (res.exitCode === 0) {
            chmodPrivateFile(fifoPath);
            expect(statSync(fifoPath).mode & 0o777).toBe(0o644);
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildLandlockWrappedCommand refuses forbidden system roots from poisoned toolchain env vars and symlinks in roSet', () => {
    if (process.platform !== 'linux') return;
    const base = mkdtempSync(join(tmpdir(), 'gv-ll-poison-'));
    const ws = join(base, 'ws');
    const fakeHome = join(base, 'home');
    mkdirSync(ws, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    const prevGobin = process.env['GOBIN'];
    const prevRustup = process.env['RUSTUP_HOME'];
    const prevBun = process.env['BUN_INSTALL'];
    const prevHome = process.env['HOME'];
    try {
      // Poisoned toolchain env vars pointing at forbidden system roots
      process.env['HOME'] = fakeHome;
      process.env['GOBIN'] = '/proc';
      process.env['RUSTUP_HOME'] = '/dev/shm';
      process.env['BUN_INSTALL'] = '/run';
      // Symlink inside $HOME (`~/bin -> /proc`)
      symlinkSync('/proc', join(fakeHome, 'bin'));

      const wrapped = buildLandlockWrappedCommand(['echo', 'hi'], {
        cwd: ws,
        python3Path: '/usr/bin/python3',
        abiVersion: 1,
      });
      const cfgRaw = wrapped[4];
      expect(typeof cfgRaw).toBe('string');
      const cfg = JSON.parse(cfgRaw!) as { readonly ro: readonly string[]; readonly rw: readonly string[] };
      expect(cfg.ro).not.toContain('/proc');
      expect(cfg.ro).not.toContain('/dev/shm');
      expect(cfg.ro).not.toContain('/run');
      expect(cfg.ro).not.toContain('/tmp');
    } finally {
      if (prevGobin === undefined) delete process.env['GOBIN']; else process.env['GOBIN'] = prevGobin;
      if (prevRustup === undefined) delete process.env['RUSTUP_HOME']; else process.env['RUSTUP_HOME'] = prevRustup;
      if (prevBun === undefined) delete process.env['BUN_INSTALL']; else process.env['BUN_INSTALL'] = prevBun;
      if (prevHome === undefined) delete process.env['HOME']; else process.env['HOME'] = prevHome;
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('ancestorChain terminates cleanly at platform roots without prepending bare backslash on Windows drive or UNC paths', () => {
    expect(ancestorChain('C:\\Users\\alice\\app', win32.dirname)).toEqual([
      'C:\\',
      'C:\\Users',
      'C:\\Users\\alice',
      'C:\\Users\\alice\\app',
    ]);
    const unc = ancestorChain('\\\\server\\share\\dir\\file', win32.dirname);
    expect(unc[0]).not.toBe('\\');
    expect(unc[unc.length - 1]).toBe('\\\\server\\share\\dir\\file');
    expect(ancestorChain('/a/b/c')).toEqual(['/', '/a', '/a/b', '/a/b/c']);
  });

  test('discoverLocalOpenAiRuntimes preserves apiKey from authenticated extraEndpoints sharing a default URL', async () => {
    const seenAuth = new Map<string, string | null>();
    const found = await discoverLocalOpenAiRuntimes({
      env: {},
      includeDefaults: true,
      extraEndpoints: [
        {
          id: 'auth-vllm',
          displayName: 'Authenticated vLLM',
          baseUrl: 'http://127.0.0.1:8000/v1',
          apiKey: 'local-vllm-secret-123',
        },
      ],
      fetchImpl: async (url, init) => {
        const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
        const hdrs = init?.headers as Record<string, string> | undefined;
        const auth = hdrs?.['authorization'] ?? hdrs?.['Authorization'] ?? null;
        seenAuth.set(urlStr, auth);
        if (urlStr === 'http://127.0.0.1:8000/v1/models') {
          if (auth === 'Bearer local-vllm-secret-123') {
            return new Response(JSON.stringify({ data: [{ id: 'llama-3.1-8b' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response('Unauthorized', { status: 401 });
        }
        return new Response('Not Found', { status: 404 });
      },
    });
    expect(seenAuth.get('http://127.0.0.1:8000/v1/models')).toBe('Bearer local-vllm-secret-123');
    const vllm = found.find((r) => r.baseUrl === 'http://127.0.0.1:8000/v1');
    expect(vllm?.reachable).toBe(true);
    expect(vllm?.models).toEqual(['llama-3.1-8b']);
    expect(vllm?.displayName).toBe('Authenticated vLLM');
  });
});
