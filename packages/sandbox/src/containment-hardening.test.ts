import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildLandlockWrappedCommand,
  buildSeatbeltProfile,
  ContainmentUnavailableError,
  createContainedKeychainRunner,
  detectBubblewrapPath,
  detectContainmentCapabilities,
  detectLandlockBackend,
  discoverOpenAiModels,
  ensurePrivateDir,
  runContained,
  spawnContainedProcess,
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
});
