import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { ancestorChain } from './fs-safety.ts';
import { isDisallowedWindowsUncHostOrShare } from './paths.ts';
import {
  assertSafeWorkspaceDir,
  buildAppContainerWorkspaceAclSpec,
  buildJobCpuRateControlBuffer,
  buildJobExtendedLimitInfoBuffer,
  buildLandlockWrappedCommand,
  buildSanitizedEnv,
  buildSeatbeltProfile,
  buildSecurityCapabilitiesDescriptor,
  buildSystemdRunScopeArgv,
  chmodPrivateFile,
  ContainmentUnavailableError,
  createContainedKeychainRunner,
  createWindowsJobSandbox,
  DANGEROUS_INJECTION_ENV_KEYS,
  deriveAppContainerProfileName,
  detectBubblewrapPath,
  detectContainmentCapabilities,
  detectLandlockBackend,
  detectLinuxCgroupAvailability,
  detectWindowsAppContainerSupport,
  discoverLocalOpenAiRuntimes,
  discoverOpenAiModels,
  ensurePrivateDir,
  hasNetworkIsolationBackend,
  isWindowsStylePath,
  matchesForbiddenSystemPath,
  JOB_OBJECT_CPU_RATE_CONTROL_ENABLE,
  JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
  JOB_OBJECT_INFO_CLASS_CPU_RATE_CONTROL,
  JOB_OBJECT_INFO_CLASS_EXTENDED_LIMIT,
  JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
  JOB_OBJECT_LIMIT_JOB_MEMORY,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  prepareWindowsAppContainerLaunch,
  PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
  readFileNoFollowSync,
  resolveShellCommandArgv,
  runContained,
  SE_GROUP_ENABLED,
  spawnContainedProcess,
  stripDynamicLinkerEnv,
  WELL_KNOWN_CAPABILITY_INTERNET_CLIENT_SID,
  WIN32_JOB_CPU_RATE_CONTROL_INFO_SIZE,
  WIN64_JOB_ACTIVE_PROCESS_LIMIT_OFFSET,
  WIN64_JOB_EXTENDED_LIMIT_INFO_SIZE,
  WIN64_JOB_LIMIT_FLAGS_OFFSET,
  WIN64_JOB_MEMORY_LIMIT_OFFSET,
  WIN64_SECURITY_CAPABILITIES_SIZE,
  WIN64_SID_AND_ATTRIBUTES_SIZE,
  wrapContainedCommand,
  wrapWithLinuxCgroup,
  writeFileAtomic,
  type ContainedProcessOptions,
  type Win32AppContainerFfi,
  type Win32JobFfi,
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
    expect(typeof live.windowsAppContainerSupported).toBe('boolean');
    expect(typeof live.windowsJobSupported).toBe('boolean');
    expect(typeof live.linuxCgroupSupported).toBe('boolean');
    expect(typeof live.available).toBe('boolean');
    expect(['bwrap', 'seatbelt', 'landlock', 'windows-appcontainer', 'windows-job', 'none']).toContain(live.preferredBackend);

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
      windowsAppContainerSupported: false,
      windowsJobSupported: false,
      linuxCgroupSupported: false,
      available: true,
      preferredBackend: 'bwrap',
    });

    // Simulated Linux host with cgroup v2 + systemd-run available
    const linuxWithCgroup = detectContainmentCapabilities({
      platform: 'linux',
      which: (bin) => (bin === 'bwrap' ? '/usr/bin/bwrap' : bin === 'systemd-run' ? '/usr/bin/systemd-run' : null),
      fileExists: (p) => p === '/usr/bin/bwrap' || p === '/usr/bin/systemd-run',
      readFile: (p) => {
        if (p === '/sys/kernel/security/lsm') return 'capability,landlock';
        if (p === '/sys/fs/cgroup/cgroup.controllers') return 'cpu io memory pids\n';
        return null;
      },
    });
    expect(linuxWithCgroup.linuxCgroupSupported).toBe(true);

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
    expect(macCaps.windowsAppContainerSupported).toBe(false);
    expect(macCaps.windowsJobSupported).toBe(false);

    // Simulated Windows host -> fails closed on AppContainer until native spawn is implemented,
    // reporting windows-job only with available=false (no OS filesystem/network containment).
    const winCaps = detectContainmentCapabilities({ platform: 'win32' });
    expect(winCaps.available).toBe(false);
    expect(winCaps.windowsAppContainerSupported).toBe(false);
    expect(winCaps.windowsJobSupported).toBe(true);
    expect(winCaps.preferredBackend).toBe('windows-job');
    expect(winCaps.unavailableReason).toContain('AppContainer');
    expect(detectWindowsAppContainerSupport()).toBe(false);

    const winJobOnlyCaps = detectContainmentCapabilities({
      platform: 'win32',
      windowsAppContainerProbe: () => false,
      windowsJobProbe: () => true,
    });
    expect(winJobOnlyCaps.available).toBe(false);
    expect(winJobOnlyCaps.windowsAppContainerSupported).toBe(false);
    expect(winJobOnlyCaps.windowsJobSupported).toBe(true);
    expect(winJobOnlyCaps.preferredBackend).toBe('windows-job');

    const winNoneCaps = detectContainmentCapabilities({
      platform: 'win32',
      windowsAppContainerProbe: () => false,
      windowsJobProbe: () => false,
    });
    expect(winNoneCaps.available).toBe(false);
    expect(winNoneCaps.preferredBackend).toBe('none');
    expect(winNoneCaps.unavailableReason).toContain('win32');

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

  test('hasNetworkIsolationBackend enforces security invariant: true ONLY for bwrap(+net) or seatbelt (false on Windows until native AppContainer spawn exists)', () => {
    expect(
      hasNetworkIsolationBackend({
        preferredBackend: 'bwrap',
        bubblewrapPath: '/usr/bin/bwrap',
        seatbeltPath: null,
        windowsAppContainerSupported: false,
        bwrapNetworkIsolated: true,
      }),
    ).toBe(true);

    expect(
      hasNetworkIsolationBackend({
        preferredBackend: 'bwrap',
        bubblewrapPath: '/usr/bin/bwrap',
        seatbeltPath: null,
        windowsAppContainerSupported: false,
        bwrapNetworkIsolated: false,
      }),
    ).toBe(false);

    expect(
      hasNetworkIsolationBackend({
        preferredBackend: 'seatbelt',
        bubblewrapPath: null,
        seatbeltPath: '/usr/bin/sandbox-exec',
        windowsAppContainerSupported: false,
      }),
    ).toBe(true);

    // Windows AppContainer MUST fail closed (false) until native CreateProcessW(EXTENDED_STARTUPINFO_PRESENT) runs at spawn time
    expect(
      hasNetworkIsolationBackend({
        preferredBackend: 'windows-appcontainer',
        bubblewrapPath: null,
        seatbeltPath: null,
        windowsAppContainerSupported: true,
      }),
    ).toBe(false);

    // CRITICAL: windows-job alone MUST NEVER claim network isolation
    expect(
      hasNetworkIsolationBackend({
        preferredBackend: 'windows-job',
        bubblewrapPath: null,
        seatbeltPath: null,
        windowsAppContainerSupported: false,
      }),
    ).toBe(false);

    expect(
      hasNetworkIsolationBackend({
        preferredBackend: 'landlock',
        bubblewrapPath: null,
        seatbeltPath: null,
        windowsAppContainerSupported: false,
      }),
    ).toBe(false);

    expect(
      hasNetworkIsolationBackend({
        preferredBackend: 'none',
        bubblewrapPath: null,
        seatbeltPath: null,
        windowsAppContainerSupported: false,
      }),
    ).toBe(false);
  });

  test('Win32 Job Object struct layout builders & FFI lifecycle enforce KILL_ON_JOB_CLOSE, memory, active processes, and CPU rate limits', () => {
    const extBuf = buildJobExtendedLimitInfoBuffer({
      maxMemoryBytes: 512 * 1024 * 1024,
      maxProcesses: 16,
    });
    expect(extBuf.byteLength).toBe(WIN64_JOB_EXTENDED_LIMIT_INFO_SIZE);
    const extView = new DataView(extBuf.buffer);
    const flags = extView.getUint32(WIN64_JOB_LIMIT_FLAGS_OFFSET, true);
    expect(flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).toBe(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);
    expect(flags & JOB_OBJECT_LIMIT_JOB_MEMORY).toBe(JOB_OBJECT_LIMIT_JOB_MEMORY);
    expect(flags & JOB_OBJECT_LIMIT_ACTIVE_PROCESS).toBe(JOB_OBJECT_LIMIT_ACTIVE_PROCESS);
    expect(extView.getUint32(WIN64_JOB_ACTIVE_PROCESS_LIMIT_OFFSET, true)).toBe(16);
    expect(extView.getBigUint64(WIN64_JOB_MEMORY_LIMIT_OFFSET, true)).toBe(BigInt(512 * 1024 * 1024));

    const cpuBuf = buildJobCpuRateControlBuffer(37.5);
    expect(cpuBuf.byteLength).toBe(WIN32_JOB_CPU_RATE_CONTROL_INFO_SIZE);
    const cpuView = new DataView(cpuBuf.buffer);
    expect(cpuView.getUint32(0, true)).toBe(JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP);
    expect(cpuView.getUint32(4, true)).toBe(3750);

    // Invalid limits reject fail-closed with RangeError
    expect(() => buildJobExtendedLimitInfoBuffer({ maxMemoryBytes: 0 })).toThrow(RangeError);
    expect(() => buildJobExtendedLimitInfoBuffer({ maxProcesses: 0 })).toThrow(RangeError);
    expect(() => buildJobCpuRateControlBuffer(-5)).toThrow(RangeError);

    // Full FFI lifecycle via injected Win32JobFfi stub
    const calls: string[] = [];
    const stubFfi: Win32JobFfi = {
      CreateJobObjectW: () => {
        calls.push('CreateJobObjectW');
        return 0x100n;
      },
      SetInformationJobObject: (hJob, cls, info, len) => {
        calls.push(`SetInformationJobObject:${hJob.toString(16)}:${cls}:${len}:${info.byteLength}`);
        return 1;
      },
      OpenProcess: (_access, _inherit, pid) => {
        calls.push(`OpenProcess:${pid}`);
        return 0x200n;
      },
      AssignProcessToJobObject: (hJob, hProc) => {
        calls.push(`Assign:${hJob.toString(16)}:${hProc.toString(16)}`);
        return 1;
      },
      TerminateJobObject: (hJob, code) => {
        calls.push(`Terminate:${hJob.toString(16)}:${code}`);
        return 1;
      },
      CloseHandle: (hObj) => {
        calls.push(`CloseHandle:${hObj.toString(16)}`);
        return 1;
      },
    };

    const job = createWindowsJobSandbox(
      { maxMemoryBytes: 256 * 1024 * 1024, maxCpuPercent: 50, maxProcesses: 8 },
      stubFfi,
    );
    expect(job).not.toBeNull();
    expect(job!.active).toBe(true);
    expect(job!.assignProcess(4242)).toBe(true);
    expect(job!.terminate(9)).toBe(true);
    job!.close();
    expect(job!.active).toBe(false);
    // Double close is a safe no-op
    job!.close();

    expect(calls).toEqual([
      'CreateJobObjectW',
      `SetInformationJobObject:100:${JOB_OBJECT_INFO_CLASS_EXTENDED_LIMIT}:${WIN64_JOB_EXTENDED_LIMIT_INFO_SIZE}:${WIN64_JOB_EXTENDED_LIMIT_INFO_SIZE}`,
      `SetInformationJobObject:100:${JOB_OBJECT_INFO_CLASS_CPU_RATE_CONTROL}:${WIN32_JOB_CPU_RATE_CONTROL_INFO_SIZE}:${WIN32_JOB_CPU_RATE_CONTROL_INFO_SIZE}`,
      'OpenProcess:4242',
      'Assign:100:200',
      'CloseHandle:200',
      'Terminate:100:9',
      'CloseHandle:100',
    ]);
  });

  test('Windows AppContainer SECURITY_CAPABILITIES grants zero internetClient capabilities when isolateNetwork=true and filters sensitive ACL paths', () => {
    const profileIso = deriveAppContainerProfileName('C:\\Users\\alice\\repo', true);
    const profileNet = deriveAppContainerProfileName('C:\\Users\\alice\\repo', false);
    expect(profileIso.length).toBeLessThanOrEqual(64);
    expect(profileIso).not.toBe(profileNet);

    // Network-isolated AppContainer MUST strip all capabilities including internetClient
    const isoCaps = buildSecurityCapabilitiesDescriptor({
      appContainerSidPtr: 0x1234_5678n,
      isolateNetwork: true,
      capabilitySids: [WELL_KNOWN_CAPABILITY_INTERNET_CLIENT_SID],
      capabilitiesArrayPtr: 0x9999n,
    });
    expect(isoCaps.buffer.byteLength).toBe(WIN64_SECURITY_CAPABILITIES_SIZE);
    expect(isoCaps.attributeType).toBe(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES);
    expect(isoCaps.networkIsolated).toBe(true);
    expect(isoCaps.capabilityCount).toBe(0);
    expect(isoCaps.capabilitySids).toEqual([]);
    const isoView = new DataView(isoCaps.buffer.buffer);
    expect(isoView.getBigUint64(0, true)).toBe(0x1234_5678n);
    expect(isoView.getBigUint64(8, true)).toBe(0n);
    expect(isoView.getUint32(16, true)).toBe(0);
    expect(isoView.getUint32(20, true)).toBe(0);

    // Non-isolated AppContainer MUST allocate SID_AND_ATTRIBUTES buffer when capabilitySidPointers are provided
    // and MUST throw RangeError if neither capabilitySidPointers nor capabilitiesArrayPtr is supplied.
    expect(() =>
      buildSecurityCapabilitiesDescriptor({
        appContainerSidPtr: 0x1234_5678n,
        isolateNetwork: false,
      }),
    ).toThrow(RangeError);

    const netCaps = buildSecurityCapabilitiesDescriptor({
      appContainerSidPtr: 0x1234_5678n,
      isolateNetwork: false,
      capabilitySidPointers: [0xfeed_face_0001n],
    });
    expect(netCaps.networkIsolated).toBe(false);
    expect(netCaps.capabilityCount).toBe(1);
    expect(netCaps.capabilitySids).toEqual([WELL_KNOWN_CAPABILITY_INTERNET_CLIENT_SID]);
    expect(netCaps.capabilitiesArrayBuffer?.byteLength).toBe(WIN64_SID_AND_ATTRIBUTES_SIZE);
    const capArrView = new DataView(netCaps.capabilitiesArrayBuffer!.buffer);
    expect(capArrView.getBigUint64(0, true)).toBe(0xfeed_face_0001n);
    expect(capArrView.getUint32(8, true)).toBe(SE_GROUP_ENABLED);
    const netView = new DataView(netCaps.buffer.buffer);
    expect(netView.getBigUint64(8, true)).not.toBe(0n);
    expect(netView.getUint32(16, true)).toBe(1);

    // Workspace ACL grant plan excludes sensitive credential/product-home paths
    const aclGrants = buildAppContainerWorkspaceAclSpec({
      workspacePath: 'C:\\Users\\alice\\repo',
      appContainerSid: 'S-1-15-2-1-2-3',
      extraRwBinds: ['C:\\Users\\alice\\.ssh', 'C:\\Users\\alice\\.goodvibes\\v4', 'C:\\Users\\alice\\cache'],
      extraRoBinds: ['C:\\Users\\alice\\.aws', 'C:\\Tools\\sdk'],
    });
    expect(aclGrants.map((g) => `${g.access}:${g.path}`)).toEqual([
      'read-write:C:\\Users\\alice\\repo',
      'read-write:C:\\Users\\alice\\cache',
      'read-only:C:\\Tools\\sdk',
    ]);

    // End-to-end prepareWindowsAppContainerLaunch via injected userenv/advapi32 FFI stub (including existing profile fallback)
    let freedSid = 0n;
    const acStub: Win32AppContainerFfi = {
      CreateAppContainerProfile: () => -2147024713, // HRESULT_ERROR_ALREADY_EXISTS
      DeriveAppContainerSidFromAppContainerName: (_name, outSid) => {
        outSid[0] = 0xabcd_ef01n;
        return 0;
      },
      FreeSid: (pSid) => {
        freedSid = pSid;
        return 0n;
      },
    };
    const launch = prepareWindowsAppContainerLaunch({
      cwd: 'C:\\Users\\alice\\repo',
      isolateNetwork: true,
      ffiOverride: acStub,
    });
    expect(launch).not.toBeNull();
    expect(launch!.appContainerSidPtr).toBe(0xabcd_ef01n);
    expect(launch!.securityCapabilities.networkIsolated).toBe(true);
    expect(launch!.securityCapabilities.capabilityCount).toBe(0);
    expect(launch!.workspaceAclGrants.length).toBe(1);
    launch!.releaseSid();
    expect(freedSid).toBe(0xabcd_ef01n);
  });

  test('Linux cgroup v2 systemd-run --user --scope wrapper builds limits, degrades gracefully without user bus, and fails closed when requireResourceLimits=true', () => {
    const argv = buildSystemdRunScopeArgv(
      ['/usr/bin/bwrap', '--', 'echo', 'ok'],
      { maxMemoryBytes: 1_073_741_824, maxCpuPercent: 50, maxProcesses: 64 },
      '/usr/bin/systemd-run',
    );
    expect(argv).toEqual([
      '/usr/bin/systemd-run',
      '--user',
      '--scope',
      '--quiet',
      '-p', 'MemoryMax=1073741824',
      '-p', 'CPUQuota=50%',
      '-p', 'TasksMax=64',
      '--',
      '/usr/bin/bwrap',
      '--',
      'echo',
      'ok',
    ]);

    // Probe succeeds -> wraps command
    const wrappedOk = wrapWithLinuxCgroup(
      ['echo', 'hello'],
      { maxMemoryBytes: 256 * 1024 * 1024, maxCpuPercent: 25, maxProcesses: 32 },
      {
        platform: 'linux',
        which: (bin) => (bin === 'systemd-run' ? '/usr/bin/systemd-run' : null),
        fileExists: (p) => p === '/usr/bin/systemd-run',
        readFile: (p) => (p === '/sys/fs/cgroup/cgroup.controllers' ? 'cpu memory pids\n' : null),
        runProbe: () => ({ exitCode: 0, stdout: new Uint8Array() }),
      },
    );
    expect(wrappedOk.applied).toBe(true);
    expect(wrappedOk.cmd.slice(0, 4)).toEqual(['/usr/bin/systemd-run', '--user', '--scope', '--quiet']);
    expect(wrappedOk.cmd).toContain('MemoryMax=268435456');
    expect(wrappedOk.cmd).toContain('CPUQuota=25%');
    expect(wrappedOk.cmd).toContain('TasksMax=32');

    // Container / CI without systemd user bus -> graceful degrade when requireResourceLimits is false
    const unavailableOpts = {
      platform: 'linux' as const,
      which: (bin: string) => (bin === 'systemd-run' ? '/usr/bin/systemd-run' : null),
      fileExists: (p: string) => p === '/usr/bin/systemd-run',
      readFile: (p: string) => (p === '/sys/fs/cgroup/cgroup.controllers' ? 'cpu memory pids\n' : null),
      runProbe: () => ({ exitCode: 1, stdout: new Uint8Array() }),
    };
    const capUnavailable = detectLinuxCgroupAvailability(unavailableOpts);
    expect(capUnavailable.available).toBe(false);
    expect(capUnavailable.cgroupV2Mounted).toBe(true);
    expect(capUnavailable.userScopeDelegated).toBe(false);

    const degraded = wrapWithLinuxCgroup(
      ['echo', 'hello'],
      { maxMemoryBytes: 256 * 1024 * 1024 },
      unavailableOpts,
    );
    expect(degraded.applied).toBe(false);
    expect(degraded.cmd).toEqual(['echo', 'hello']);
    expect(degraded.reason).toContain('systemd-run');

    // Same unavailable host with requireResourceLimits=true -> MUST throw ContainmentUnavailableError
    expect(() =>
      wrapWithLinuxCgroup(
        ['echo', 'hello'],
        { maxMemoryBytes: 256 * 1024 * 1024, requireResourceLimits: true },
        unavailableOpts,
      ),
    ).toThrow(ContainmentUnavailableError);
  });

  test('resolveShellCommandArgv resolves POSIX sh and Windows Git-Bash / pwsh / powershell.exe cleanly', () => {
    expect(resolveShellCommandArgv('echo hi', 'linux')).toEqual(['sh', '-c', 'echo hi']);
    expect(resolveShellCommandArgv('echo hi', 'darwin')).toEqual(['sh', '-c', 'echo hi']);

    // Windows with Git-Bash installed
    expect(
      resolveShellCommandArgv('echo hi', 'win32', {
        fileExists: (p) => p === 'C:\\Program Files\\Git\\bin\\bash.exe',
        which: () => null,
        env: { ProgramFiles: 'C:\\Program Files' },
      }),
    ).toEqual(['C:\\Program Files\\Git\\bin\\bash.exe', '-c', 'echo hi']);

    // Windows skips WSL System32\bash.exe stub and prefers pwsh.exe
    expect(
      resolveShellCommandArgv('Write-Output hi', 'win32', {
        fileExists: (p) => p === 'C:\\Windows\\System32\\bash.exe' || p === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        which: (bin) =>
          bin === 'bash.exe'
            ? 'C:\\Windows\\System32\\bash.exe'
            : bin === 'pwsh.exe'
              ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
              : null,
        env: {},
      }),
    ).toEqual([
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Write-Output hi',
    ]);

    // Windows without Git-Bash or pwsh falls back to powershell.exe
    expect(
      resolveShellCommandArgv('Write-Output hi', 'win32', {
        fileExists: (p) => p === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        which: () => null,
        env: { SystemRoot: 'C:\\Windows' },
      }),
    ).toEqual([
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Write-Output hi',
    ]);
  });

  test('assertSafeWorkspaceDir refuses Windows drive/system roots and UNC device paths', () => {
    for (const forbidden of [
      'C:\\',
      'C:/',
      'D:\\',
      'C:\\Windows',
      'C:\\Windows\\System32',
      'c:\\windows\\system32\\drivers',
      'C:\\Program Files',
      'C:\\Program Files (x86)\\Common Files',
      'C:\\ProgramData',
      'C:\\Users',
      '\\\\?\\C:\\Windows',
      '\\\\.\\PhysicalDrive0',
    ]) {
      expect(() => assertSafeWorkspaceDir(forbidden)).toThrow(/system root/i);
    }
  });

  test('readFileNoFollowSync reads regular files, enforces maxBytes, and refuses symlinks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-nofollow-'));
    try {
      const real = join(dir, 'secret.txt');
      const link = join(dir, 'link.txt');
      writeFileSync(real, 'hello-world', 'utf8');
      symlinkSync(real, link);

      expect(readFileNoFollowSync(real).toString('utf8')).toBe('hello-world');
      expect(() => readFileNoFollowSync(real, { maxBytes: 4 })).toThrow(/maximum allowed size/i);
      expect(() => readFileNoFollowSync(link)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Landlock launcher uses O_NOFOLLOW and blocks forbidden binary auto-binds; Seatbelt grants literal-only rule for /tmp execPath', () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-ll-sb-'));
    const ws = join(base, 'ws');
    const fakeHome = join(base, 'home');
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
    const sshBin = join(fakeHome, '.ssh', 'evil-bin');
    writeFileSync(sshBin, '#!/bin/sh\necho nope\n', { mode: 0o755 });
    try {
      const wrapped = buildLandlockWrappedCommand([sshBin], {
        python3Path: '/usr/bin/python3',
        abiVersion: 3,
        cwd: ws,
        homeDir: fakeHome,
      });
      const launcherSrc = wrapped[3] ?? '';
      expect(launcherSrc).toContain('O_NOFOLLOW');
      expect(launcherSrc).toContain('S_ISLNK');
      const cfgJson = JSON.parse(wrapped[4] ?? '{}') as { ro?: string[] };
      expect(cfgJson.ro ?? []).not.toContain(sshBin);
      expect((cfgJson.ro ?? []).some((p) => p.includes('.ssh'))).toBe(false);

      // Seatbelt: if own execPath is inside /tmp, must NOT grant (subpath "/tmp"), only literal execPath
      const sbpl = buildSeatbeltProfile(ws, true, fakeHome, undefined, {
        ownExecPathOverride: '/tmp/portable-bun',
      });
      expect(sbpl).not.toContain('(subpath "/tmp")');
      expect(sbpl).not.toContain('(subpath "/private/tmp")');
      expect(sbpl).toContain('(literal "/tmp/portable-bun")');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('matchesForbiddenSystemPath & isWindowsStylePath reject forward-slash Windows device/UNC paths cross-platform', () => {
    for (const forbidden of [
      '//./PhysicalDrive0',
      '//?/C:/Windows',
      '//?/C:/Windows/System32',
      '//server/share',
      '//server/share/',
    ]) {
      expect(isWindowsStylePath(forbidden), `${forbidden} must be recognized as Windows-style`).toBe(true);
      expect(matchesForbiddenSystemPath(forbidden, true), `${forbidden} must match forbidden system path`).toBe(true);
      expect(() => assertSafeWorkspaceDir(forbidden)).toThrow(/system root/i);
    }
    expect(isWindowsStylePath('//server/share/subdir')).toBe(true);
    expect(matchesForbiddenSystemPath('//server/share/subdir', true)).toBe(false);
  });

  test('readOnlyCwd and extraRoBinds enforce read-only cwd and nested RO subtrees across bwrap, Seatbelt, and Landlock', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-ro-cwd-'));
    const ws = join(base, 'ws');
    const wsSrc = join(ws, 'src');
    const wsSub = join(ws, 'sub');
    const wsNestedRo = join(wsSub, 'vendor');
    const roRoot = join(base, 'ro-root');
    const roSub = join(roRoot, 'sub');
    mkdirSync(wsSrc, { recursive: true });
    mkdirSync(wsNestedRo, { recursive: true });
    mkdirSync(roSub, { recursive: true });
    writeFileSync(join(wsSrc, 'ok.ts'), 'export const ok = 1;\n');
    writeFileSync(join(wsNestedRo, 'locked.ts'), 'export const locked = 1;\n');
    writeFileSync(join(roSub, 'file.ts'), 'export const ro = 1;\n');

    const realWs = realpathSync(ws);
    const realWsSrc = realpathSync(wsSrc);
    const realWsSub = realpathSync(wsSub);
    const realWsNestedRo = realpathSync(wsNestedRo);
    const realRoRoot = realpathSync(roRoot);
    const realRoSub = realpathSync(roSub);

    try {
      // 1. macOS Seatbelt profile checks
      const sbplExplicitRo = buildSeatbeltProfile(roRoot, true, base, undefined, { readOnlyCwd: true });
      const writeLineExplicit = sbplExplicitRo.split('\n').find((l) => l.startsWith('(allow file-write* ')) ?? '';
      expect(writeLineExplicit).not.toContain(realRoRoot);
      expect(sbplExplicitRo).toContain(`(deny file-write* (subpath "${realRoRoot}") (literal "${realRoRoot}"))`);

      const sbplRoSub = buildSeatbeltProfile(roSub, true, base, undefined, { extraRoBinds: [roRoot] });
      const writeLineRoSub = sbplRoSub.split('\n').find((l) => l.startsWith('(allow file-write* ')) ?? '';
      expect(writeLineRoSub).not.toContain(realRoSub);
      expect(sbplRoSub).toContain(`(deny file-write* (subpath "${realRoRoot}") (literal "${realRoRoot}"))`);

      const sbplNestedRo = buildSeatbeltProfile(ws, true, base, undefined, { extraRoBinds: [wsNestedRo] });
      const allowWriteIdx = sbplNestedRo.indexOf('(allow file-write* ');
      const denyNestedIdx = sbplNestedRo.indexOf(`(deny file-write* (subpath "${realWsNestedRo}") (literal "${realWsNestedRo}"))`);
      expect(allowWriteIdx).toBeGreaterThan(-1);
      expect(denyNestedIdx).toBeGreaterThan(allowWriteIdx);
      expect(sbplNestedRo).toContain(`(deny file-write-unlink (literal "${realWsSub}"))`);

      // 2. Linux Landlock config checks
      const llExplicitRo = buildLandlockWrappedCommand(['/bin/echo', 'hi'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 3,
        cwd: roRoot,
        readOnlyCwd: true,
        homeDir: base,
      });
      const llExplicitCfg = JSON.parse(llExplicitRo[4] ?? '{}') as { ro?: string[]; rw?: string[] };
      expect(llExplicitCfg.rw ?? []).not.toContain(realRoRoot);
      expect(llExplicitCfg.ro ?? []).toContain(realRoRoot);

      const llRoSub = buildLandlockWrappedCommand(['/bin/echo', 'hi'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 3,
        cwd: roSub,
        extraRoBinds: [roRoot],
        homeDir: base,
      });
      const llRoSubCfg = JSON.parse(llRoSub[4] ?? '{}') as { ro?: string[]; rw?: string[] };
      expect(llRoSubCfg.rw ?? []).not.toContain(realRoSub);
      expect(llRoSubCfg.rw ?? []).not.toContain(realRoRoot);
      expect(llRoSubCfg.ro ?? []).toContain(realRoRoot);
      expect(llRoSubCfg.ro ?? []).toContain(realRoSub);

      const llNestedRo = buildLandlockWrappedCommand(['/bin/echo', 'hi'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 3,
        cwd: ws,
        extraRoBinds: [wsNestedRo],
        homeDir: base,
      });
      const llNestedCfg = JSON.parse(llNestedRo[4] ?? '{}') as { ro?: string[]; rw?: string[] };
      expect(llNestedCfg.rw ?? []).not.toContain(realWs);
      expect(llNestedCfg.rw ?? []).not.toContain(realWsSub);
      expect(llNestedCfg.rw ?? []).not.toContain(realWsNestedRo);
      expect(llNestedCfg.rw ?? []).toContain(realWsSrc);
      expect(llNestedCfg.ro ?? []).toContain(realWsNestedRo);

      // 3. Linux bwrap argv + live execution proof
      if (detectBubblewrapPath()) {
        const wExplicit = wrapContainedCommand(['/bin/sh', '-c', 'touch pwn'], {
          cwd: roRoot,
          useBubblewrap: true,
          readOnlyCwd: true,
        });
        expect(wExplicit.cmd.join(' ')).toContain(`--ro-bind ${realRoRoot} ${realRoRoot}`);
        expect(wExplicit.cmd.join(' ')).not.toContain(`--bind ${realRoRoot} ${realRoRoot}`);

        const wRoPrimary = wrapContainedCommand(['/bin/sh', '-c', 'touch pwn'], {
          cwd: roRoot,
          useBubblewrap: true,
          extraRoBinds: [roRoot],
        });
        expect(wRoPrimary.cmd.join(' ')).toContain(`--ro-bind ${realRoRoot} ${realRoRoot}`);
        expect(wRoPrimary.cmd.join(' ')).not.toContain(`--bind ${realRoRoot} ${realRoRoot}`);

        const wRoSub = wrapContainedCommand(['/bin/sh', '-c', 'touch pwn'], {
          cwd: roSub,
          useBubblewrap: true,
          extraRoBinds: [roRoot],
        });
        expect(wRoSub.cmd.join(' ')).toContain(`--ro-bind ${realRoSub} ${realRoSub}`);
        expect(wRoSub.cmd.join(' ')).not.toContain(`--bind ${realRoSub} ${realRoSub}`);

        // Live bwrap EROFS verification for readOnlyCwd, primary RO root, RO ancestor cwd, and nested RO root
        const liveRo1 = await runContained(['/bin/sh', '-c', 'touch pwn'], {
          cwd: roRoot,
          useBubblewrap: true,
          readOnlyCwd: true,
        });
        expect(liveRo1.exitCode).not.toBe(0);
        expect(existsSync(join(roRoot, 'pwn'))).toBe(false);

        const liveRo2 = await runContained(['/bin/sh', '-c', 'touch pwn'], {
          cwd: roSub,
          useBubblewrap: true,
          extraRoBinds: [roRoot],
        });
        expect(liveRo2.exitCode).not.toBe(0);
        expect(existsSync(join(roSub, 'pwn'))).toBe(false);

        const liveNestedRo = await runContained(['/bin/sh', '-c', `touch "${realWsNestedRo}/pwn"`], {
          cwd: ws,
          useBubblewrap: true,
          extraRoBinds: [wsNestedRo],
        });
        expect(liveNestedRo.exitCode).not.toBe(0);
        expect(existsSync(join(wsNestedRo, 'pwn'))).toBe(false);
      }

      // 4. Landlock & bwrap hardening for extraRwBinds ancestors of readOnlyCwd, nested RO VFS parent-rename,
      // and nonexistent nested safeExtraRoPaths
      const rwAncestor = join(base, 'rw-parent');
      const rwSub = join(rwAncestor, 'sub');
      const nestedRoCwd = join(rwSub, 'repo-a');
      const rwSiblingDir = join(rwAncestor, 'writable-sibling');
      const rwSubSiblingFile = join(rwSub, 'sibling.txt');
      mkdirSync(nestedRoCwd, { recursive: true });
      mkdirSync(rwSiblingDir, { recursive: true });
      writeFileSync(join(nestedRoCwd, 'locked.txt'), 'original\n');
      writeFileSync(rwSubSiblingFile, 'before\n');

      const realRwAncestor = realpathSync(rwAncestor);
      const realRwSub = realpathSync(rwSub);
      const realNestedRoCwd = realpathSync(nestedRoCwd);
      const realRwSiblingDir = realpathSync(rwSiblingDir);
      const realRwSubSiblingFile = realpathSync(rwSubSiblingFile);

      // 4a. Landlock: extraRwBinds ancestor of readOnlyCwd must NEVER add ancestor or readOnlyCwd to rwSet
      const llAncestorRw = buildLandlockWrappedCommand(['/bin/echo', 'hi'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 3,
        cwd: nestedRoCwd,
        readOnlyCwd: true,
        extraRwBinds: [rwAncestor],
        homeDir: base,
      });
      const llAncestorCfg = JSON.parse(llAncestorRw[4] ?? '{}') as { ro?: string[]; rw?: string[] };
      expect(llAncestorCfg.rw ?? []).not.toContain(realRwAncestor);
      expect(llAncestorCfg.rw ?? []).not.toContain(realRwSub);
      expect(llAncestorCfg.rw ?? []).not.toContain(realNestedRoCwd);
      expect(llAncestorCfg.rw ?? []).toContain(realRwSiblingDir);
      expect(llAncestorCfg.rw ?? []).toContain(realRwSubSiblingFile);
      expect(llAncestorCfg.ro ?? []).toContain(realNestedRoCwd);
      expect(llAncestorCfg.ro ?? []).toContain(realRwAncestor);

      // 4b. Landlock: privateTmpDir ancestor of readOnlyCwd also cannot defeat readOnlyCwd
      const llTmpAncestor = buildLandlockWrappedCommand(['/bin/echo', 'hi'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 3,
        cwd: nestedRoCwd,
        readOnlyCwd: true,
        privateTmpDir: rwAncestor,
        homeDir: base,
      });
      const llTmpCfg = JSON.parse(llTmpAncestor[4] ?? '{}') as { ro?: string[]; rw?: string[] };
      expect(llTmpCfg.rw ?? []).not.toContain(realRwAncestor);
      expect(llTmpCfg.rw ?? []).not.toContain(realNestedRoCwd);

      // 4c. Live Linux bwrap proofs:
      //  - nested RO bind inside writable cwd blocks `mv sub sub.moved` (EBUSY) while sibling stays writable
      //  - nested readOnlyCwd inside extraRwBinds emits `--ro-bind realCwd realCwd` AFTER overlay mounts,
      //    blocks writes to readOnlyCwd (EROFS) AND blocks `mv sub sub.moved` (EBUSY)
      //  - nonexistent nested safeExtraRoPaths cannot be created on host and leave zero host artifacts
      if (detectBubblewrapPath()) {
        // Nested RO bind parent-rename proof
        const wsSubSibling = join(wsSub, 'writable-sibling.txt');
        writeFileSync(wsSubSibling, 'init\n');
        const realWsSubSibling = realpathSync(wsSubSibling);
        const wNestedRo = wrapContainedCommand(['/bin/true'], {
          cwd: ws,
          useBubblewrap: true,
          extraRoBinds: [wsNestedRo],
        });
        const nestedOverlayIdx = wNestedRo.cmd.join(' ').indexOf(`--tmpfs ${realWsSub}`);
        const nestedRoBindIdx = wNestedRo.cmd.join(' ').indexOf(`--ro-bind ${realWsNestedRo} ${realWsNestedRo}`);
        expect(nestedOverlayIdx).toBeGreaterThan(-1);
        expect(nestedRoBindIdx).toBeGreaterThan(nestedOverlayIdx);

        const liveRenameNestedRo = await runContained(
          [
            '/bin/sh',
            '-c',
            `! mv "${realWsSub}" "${realWsSub}.moved" 2>/dev/null && ! touch "${realWsNestedRo}/pwn" 2>/dev/null && echo updated > "${realWsSubSibling}"`,
          ],
          { cwd: ws, useBubblewrap: true, extraRoBinds: [wsNestedRo] },
        );
        expect(liveRenameNestedRo.exitCode).toBe(0);
        expect(existsSync(`${wsSub}.moved`)).toBe(false);
        expect(existsSync(join(wsNestedRo, 'pwn'))).toBe(false);
        expect(readFileSync(wsSubSibling, 'utf8').trim()).toBe('updated');

        // Nested readOnlyCwd inside extraRwBinds ancestor proof
        const wNestedRoCwd = wrapContainedCommand(['/bin/true'], {
          cwd: nestedRoCwd,
          useBubblewrap: true,
          readOnlyCwd: true,
          extraRwBinds: [rwAncestor],
        });
        const wNestedRoCwdJoined = wNestedRoCwd.cmd.join(' ');
        const subOverlayIdx = wNestedRoCwdJoined.indexOf(`--tmpfs ${realRwSub}`);
        const cwdRoBindIdx = wNestedRoCwdJoined.indexOf(`--ro-bind ${realNestedRoCwd} ${realNestedRoCwd}`);
        expect(subOverlayIdx).toBeGreaterThan(-1);
        expect(cwdRoBindIdx).toBeGreaterThan(subOverlayIdx);

        const liveNestedRoCwd = await runContained(
          [
            '/bin/sh',
            '-c',
            [
              `! touch "${realNestedRoCwd}/pwn" 2>/dev/null`,
              `! mv "${realRwSub}" "${realRwSub}.moved" 2>/dev/null`,
              `! mv "${realNestedRoCwd}" "${realNestedRoCwd}.moved" 2>/dev/null`,
              `test "$(cat "${realNestedRoCwd}/locked.txt")" = "original"`,
              `echo sibling-ok > "${realRwSubSiblingFile}"`,
            ].join(' && '),
          ],
          { cwd: nestedRoCwd, useBubblewrap: true, readOnlyCwd: true, extraRwBinds: [rwAncestor] },
        );
        expect(liveNestedRoCwd.exitCode).toBe(0);
        expect(existsSync(join(nestedRoCwd, 'pwn'))).toBe(false);
        expect(existsSync(`${rwSub}.moved`)).toBe(false);
        expect(readFileSync(rwSubSiblingFile, 'utf8').trim()).toBe('sibling-ok');

        // Nonexistent nested safeExtraRoPaths cannot be created on host and leave zero host files/dirs
        const nonexistentRo1 = join(wsSub, 'future-ro');
        const nonexistentDir = join(ws, 'missing-parent');
        const nonexistentRo2 = join(nonexistentDir, 'future-child');
        const liveMissingRo = await runContained(
          [
            '/bin/sh',
            '-c',
            [
              `! mkdir "${nonexistentRo1}" 2>/dev/null`,
              `! mkdir -p "${nonexistentRo2}/sub" 2>/dev/null`,
              `! mv "${realWsSub}" "${realWsSub}.moved" 2>/dev/null`,
              `echo discarded > "${nonexistentRo1}" 2>/dev/null || true`,
            ].join(' && '),
          ],
          { cwd: ws, useBubblewrap: true, extraRoBinds: [nonexistentRo1, nonexistentRo2] },
        );
        expect(liveMissingRo.exitCode).toBe(0);
        expect(existsSync(nonexistentRo1)).toBe(false);
        expect(existsSync(nonexistentDir)).toBe(false);
        expect(existsSync(`${wsSub}.moved`)).toBe(false);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('Linux setsid wrapper in runContained and spawnContainedProcess uses -w and waits for child exit code', async () => {
    if (process.platform !== 'linux' || !Bun.which('setsid')) return;
    const dir = mkdtempSync(join(tmpdir(), 'gv-setsid-wait-'));
    try {
      // Run inside a setsid session leader (so a nested setsid without -w MUST fork and would immediately exit 0!)
      const res = await runContained(['/bin/sh', '-c', 'echo waited-ok; exit 42'], {
        cwd: dir,
        useBubblewrap: false,
      });
      expect(res.exitCode).toBe(42);
      expect(res.stdout.trim()).toBe('waited-ok');

      const child = spawnContainedProcess(['/bin/sh', '-c', 'echo proc-waited; exit 37'], {
        cwd: dir,
        sandboxPolicy: 'host',
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const out = await new Response(child.stdout).text();
      const code = await child.exited;
      expect(code).toBe(37);
      expect(out.trim()).toBe('proc-waited');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bwrap symlink-backed overlays never re-expose nested RO dirs or sensitive subtrees read-write', async () => {
    if (detectBubblewrapPath() === null) return;
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gv-bwrap-symlink-overlay-ro-')));
    const origHome = process.env['HOME'];
    const origKube = process.env['KUBECONFIG'];
    try {
      const fakeHome = join(base, 'home');
      const dotfilesCfg = join(fakeHome, 'dotfiles', 'config');
      const roSubDir = join(dotfilesCfg, 'ro-sub');
      const deepSubDir = join(dotfilesCfg, 'deep');
      const deepRoFile = join(deepSubDir, 'locked.txt');
      const secSubDir = join(dotfilesCfg, 'sec-sub');
      const kubeFile = join(secSubDir, 'kube.yaml');
      const ghostParent = join(dotfilesCfg, 'ghost-parent');
      const ghostRoTarget = join(ghostParent, 'future-ro');
      const safeSubDir = join(dotfilesCfg, 'safe-sub');
      const topRoDir = join(fakeHome, 'top-ro');
      const topRoInner = join(topRoDir, 'inner');

      for (const d of [roSubDir, deepSubDir, secSubDir, ghostParent, safeSubDir, topRoInner]) {
        mkdirSync(d, { recursive: true });
      }
      writeFileSync(join(roSubDir, 'ro.txt'), 'ro-sub-original', 'utf8');
      writeFileSync(deepRoFile, 'deep-ro-original', 'utf8');
      writeFileSync(kubeFile, 'kube-secret', 'utf8');
      writeFileSync(join(safeSubDir, 'ok.txt'), 'safe-original', 'utf8');
      writeFileSync(join(topRoInner, 'secret.txt'), 'top-ro-original', 'utf8');

      // Symlink ~/.config -> ~/dotfiles/config (contains nested RO dir, RO file ancestor, sensitive ancestor, nonexistent RO ancestor, and safe sibling)
      symlinkSync(dotfilesCfg, join(fakeHome, '.config'));
      // Symlink ~/.cache -> ~/top-ro/inner (directly inside an existing nested RO directory)
      symlinkSync(topRoInner, join(fakeHome, '.cache'));

      process.env['HOME'] = fakeHome;
      process.env['KUBECONFIG'] = kubeFile;

      const wrapped = wrapContainedCommand(['/bin/sh', '-c', 'true'], {
        cwd: fakeHome,
        useBubblewrap: true,
        extraRoBinds: [roSubDir, deepRoFile, ghostRoTarget, topRoDir],
      });
      // None of the nested RO or sensitive-ancestor children may be RW-bound via ~/.config or ~/.cache
      for (let i = 0; i < wrapped.cmd.length - 2; i += 1) {
        if (wrapped.cmd[i] === '--bind') {
          const dst = wrapped.cmd[i + 2]!;
          expect(dst).not.toBe(join(fakeHome, '.config', 'ro-sub'));
          expect(dst).not.toBe(join(fakeHome, '.config', 'deep'));
          expect(dst).not.toBe(join(fakeHome, '.config', 'sec-sub'));
          expect(dst).not.toBe(join(fakeHome, '.config', 'ghost-parent'));
          expect(dst).not.toBe(join(fakeHome, '.cache', 'secret.txt'));
        }
      }

      // Live bwrap execution proves writes via ~/.config/* and ~/.cache/* cannot mutate RO or sensitive targets,
      // while benign sibling ~/.config/safe-sub/ok.txt remains accessible.
      const liveRes = await runContained(
        [
          '/bin/sh',
          '-c',
          [
            'echo pwn > .config/ro-sub/ro.txt 2>/dev/null || true',
            'echo pwn > .config/deep/locked.txt 2>/dev/null || true',
            'cat .config/sec-sub/kube.yaml 2>/dev/null; r_kube=$?',
            'echo pwn > .config/sec-sub/kube.yaml 2>/dev/null || true',
            'echo pwn > .config/ghost-parent/future-ro 2>/dev/null || true',
            'echo pwn > .cache/secret.txt 2>/dev/null || true',
            'cat .config/safe-sub/ok.txt',
            'printf "|%s" "$r_kube"',
          ].join('; '),
        ],
        {
          cwd: fakeHome,
          useBubblewrap: true,
          extraRoBinds: [roSubDir, deepRoFile, ghostRoTarget, topRoDir],
        },
      );
      expect(liveRes.sandboxedWithBwrap).toBe(true);
      expect(liveRes.stdout).toMatch(/^safe-original\|[1-9]/);
      expect(readFileSync(join(roSubDir, 'ro.txt'), 'utf8')).toBe('ro-sub-original');
      expect(readFileSync(deepRoFile, 'utf8')).toBe('deep-ro-original');
      expect(readFileSync(kubeFile, 'utf8')).toBe('kube-secret');
      expect(existsSync(ghostRoTarget)).toBe(false);
      expect(readFileSync(join(topRoInner, 'secret.txt'), 'utf8')).toBe('top-ro-original');
    } finally {
      if (origHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = origHome;
      if (origKube === undefined) delete process.env['KUBECONFIG'];
      else process.env['KUBECONFIG'] = origKube;
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('bwrap, Landlock, and Seatbelt allow v4 GoodVibes worktree extraRoBinds while rejecting product-home, v3 worktrees, and sensitive paths', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gv-v4-worktree-ro-')));
    const origHome = process.env['HOME'];
    const origKube = process.env['KUBECONFIG'];
    try {
      const fakeHome = join(base, 'home');
      const workCwd = join(base, 'project-a');
      const gvRoot = join(fakeHome, '.goodvibes');
      const gvV4 = join(gvRoot, 'v4');
      const v4WtRoot = join(gvV4, 'worktrees');
      const v4Wt1 = join(v4WtRoot, 'wt-1');
      const v4Wt2 = join(v4WtRoot, 'wt-2');
      const v4Wt1Locked = join(v4Wt1, 'locked');
      const v3Wt = join(gvRoot, 'worktrees', 'v3-wt');
      const v3SubWt = join(gvRoot, 'v3', 'worktrees', 'v3-wt');
      const extLinkToWt = join(base, 'ext-link-to-wt');
      const evilWtLink = join(v4WtRoot, 'evil-link');
      const kubeInWt2 = join(v4Wt2, 'kube.yaml');

      for (const d of [workCwd, v4Wt1Locked, v4Wt2, v3Wt, v3SubWt]) {
        mkdirSync(d, { recursive: true });
      }
      writeFileSync(join(gvV4, 'vault.db'), 'vault-secret', 'utf8');
      writeFileSync(join(v4Wt1, 'readme.txt'), 'wt1-readme', 'utf8');
      writeFileSync(join(v4Wt1Locked, 'pinned.txt'), 'locked-content', 'utf8');
      writeFileSync(kubeInWt2, 'kube-in-wt2', 'utf8');
      symlinkSync(v4Wt1, extLinkToWt);
      symlinkSync(join(gvV4, 'vault.db'), evilWtLink);

      process.env['HOME'] = fakeHome;
      process.env['KUBECONFIG'] = kubeInWt2;

      const rejectedRoBinds = [
        gvRoot,
        gvV4,
        v4WtRoot,
        join(gvV4, 'vault.db'),
        v3Wt,
        v3SubWt,
        extLinkToWt,
        evilWtLink,
        v4Wt2, // contains relocated sensitive KUBECONFIG
      ];

      // 1. Landlock: allows v4Wt1 RO, rejects all non-worktree/v3/symlink/sensitive paths and extraRwBinds on v4Wt1
      const ll = buildLandlockWrappedCommand(['/bin/true'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 4,
        cwd: workCwd,
        homeDir: fakeHome,
        privateTmpDir: join(base, 'tmp'),
        extraRoBinds: [v4Wt1, ...rejectedRoBinds],
        extraRwBinds: [v4Wt1],
      });
      const llCfg = JSON.parse(ll[4]!) as { ro: string[]; rw: string[] };
      expect(llCfg.ro).toContain(v4Wt1);
      expect(llCfg.rw).not.toContain(v4Wt1);
      for (const rejected of rejectedRoBinds) {
        expect(llCfg.ro, `Landlock must reject extraRoBind ${rejected}`).not.toContain(rejected);
      }

      // 2. Seatbelt: carves out v4Wt1 read AFTER productHomeDenyReadRules and BEFORE otherDenyReadRules, and denies writes
      const sbpl = buildSeatbeltProfile(workCwd, true, fakeHome, join(base, 'tmp'), {
        extraRoBinds: [v4Wt1, ...rejectedRoBinds],
        extraRwBinds: [v4Wt1],
      });
      const denyGvReadIdx = sbpl.indexOf(`(deny file-read* (subpath "${gvRoot}")`);
      const carveOutReadIdx = sbpl.indexOf(`(allow file-read* (subpath "${v4Wt1}")`);
      const denyShadowIdx = sbpl.indexOf('(deny file-read* (literal "/etc/shadow")');
      expect(denyGvReadIdx).toBeGreaterThan(-1);
      expect(carveOutReadIdx).toBeGreaterThan(denyGvReadIdx);
      expect(denyShadowIdx).toBeGreaterThan(carveOutReadIdx);
      expect(sbpl).toContain(`(deny file-write* (subpath "${v4Wt1}") (literal "${v4Wt1}"))`);
      for (const rejected of [v3Wt, v3SubWt, extLinkToWt, evilWtLink, v4Wt2]) {
        expect(sbpl, `Seatbelt must not allow extraRoBind ${rejected}`).not.toContain(`(subpath "${rejected}")`);
      }

      // 3. bwrap: allows v4Wt1 RO (and nested RO inside v4Wt1 cwd), rejects all forbidden paths, verified live!
      if (detectBubblewrapPath() !== null) {
        const wrapped = wrapContainedCommand(['/bin/true'], {
          cwd: workCwd,
          useBubblewrap: true,
          extraRoBinds: [v4Wt1, ...rejectedRoBinds],
          extraRwBinds: [v4Wt1],
        });
        expect(wrapped.cmd).toContain(v4Wt1);
        for (const rejected of [v3Wt, v3SubWt, extLinkToWt, evilWtLink, v4Wt2]) {
          expect(wrapped.cmd, `bwrap must reject extraRoBind ${rejected}`).not.toContain(rejected);
        }

        const liveRo = await runContained(
          [
            '/bin/sh',
            '-c',
            [
              `cat "${join(v4Wt1, 'readme.txt')}"`,
              `echo pwn > "${join(v4Wt1, 'readme.txt')}" 2>/dev/null; r_w=$?`,
              `cat "${join(gvV4, 'vault.db')}" 2>/dev/null; r_v=$?`,
              'printf "|%s|%s" "$r_w" "$r_v"',
            ].join('; '),
          ],
          {
            cwd: workCwd,
            useBubblewrap: true,
            extraRoBinds: [v4Wt1, ...rejectedRoBinds],
          },
        );
        expect(liveRo.sandboxedWithBwrap).toBe(true);
        expect(liveRo.stdout).toMatch(/^wt1-readme\|[1-9]\|[1-9]$/);
        expect(readFileSync(join(v4Wt1, 'readme.txt'), 'utf8')).toBe('wt1-readme');

        // Also verify nested RO bind inside a v4 worktree cwd
        const liveNestedInWt = await runContained(
          [
            '/bin/sh',
            '-c',
            [
              `cat "${join(v4Wt1Locked, 'pinned.txt')}"`,
              `echo pwn > "${join(v4Wt1Locked, 'pinned.txt')}" 2>/dev/null; r_l=$?`,
              'printf "|%s" "$r_l"',
            ].join('; '),
          ],
          {
            cwd: v4Wt1,
            useBubblewrap: true,
            extraRoBinds: [v4Wt1Locked],
          },
        );
        expect(liveNestedInWt.sandboxedWithBwrap).toBe(true);
        expect(liveNestedInWt.stdout).toMatch(/^locked-content\|[1-9]$/);
        expect(readFileSync(join(v4Wt1Locked, 'pinned.txt'), 'utf8')).toBe('locked-content');
      }
    } finally {
      if (origHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = origHome;
      if (origKube === undefined) delete process.env['KUBECONFIG'];
      else process.env['KUBECONFIG'] = origKube;
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('v4 worktree cwd never exempts relocated sensitive credentials (KUBECONFIG inside worktree, GNUPGHOME = worktree) in Landlock or bwrap', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gv-v4-wt-relocated-creds-')));
    const origHome = process.env['HOME'];
    const origKube = process.env['KUBECONFIG'];
    const origGnupg = process.env['GNUPGHOME'];
    const origDocker = process.env['DOCKER_CONFIG'];
    try {
      const fakeHome = join(base, 'home');
      const v4WtRoot = join(fakeHome, '.goodvibes', 'v4', 'worktrees');
      const v4Wt = join(v4WtRoot, 'wt-creds');
      const v4WtSub = join(v4Wt, 'sub');
      const kubeDirect = join(v4Wt, 'kube.yaml');
      const kubeNested = join(v4WtSub, 'kube-nested.yaml');
      const safeDirect = join(v4Wt, 'readme.txt');
      const safeNested = join(v4WtSub, 'ok.txt');

      mkdirSync(v4WtSub, { recursive: true });
      writeFileSync(kubeDirect, 'kube-direct-secret', 'utf8');
      writeFileSync(kubeNested, 'kube-nested-secret', 'utf8');
      writeFileSync(safeDirect, 'safe-direct-data', 'utf8');
      writeFileSync(safeNested, 'safe-nested-data', 'utf8');

      process.env['HOME'] = fakeHome;
      delete process.env['GNUPGHOME'];
      delete process.env['DOCKER_CONFIG'];

      // Case 1: KUBECONFIG placed inside v4 worktree (direct + nested) with cwd = v4Wt
      process.env['KUBECONFIG'] = `${kubeDirect}:${kubeNested}`;

      // 1a. Landlock unit check (writable cwd = v4Wt): neither v4Wt nor kube files may be in rw or ro
      const llRw = buildLandlockWrappedCommand(['/bin/true'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 4,
        cwd: v4Wt,
        homeDir: fakeHome,
        privateTmpDir: join(base, 'tmp-rw'),
      });
      const llRwCfg = JSON.parse(llRw[4]!) as { ro: string[]; rw: string[] };
      expect(llRwCfg.rw).not.toContain(v4Wt);
      expect(llRwCfg.ro).not.toContain(v4Wt);
      expect(llRwCfg.rw).not.toContain(kubeDirect);
      expect(llRwCfg.ro).not.toContain(kubeDirect);
      expect(llRwCfg.rw).not.toContain(kubeNested);
      expect(llRwCfg.ro).not.toContain(kubeNested);
      expect(llRwCfg.rw).toContain(safeDirect);
      expect(llRwCfg.rw).toContain(safeNested);

      // 1b. Landlock unit check (readOnlyCwd = true): v4Wt and kube files must not be exposed RO either
      const llRo = buildLandlockWrappedCommand(['/bin/true'], {
        python3Path: '/usr/bin/python3',
        abiVersion: 4,
        cwd: v4Wt,
        homeDir: fakeHome,
        readOnlyCwd: true,
        privateTmpDir: join(base, 'tmp-ro'),
      });
      const llRoCfg = JSON.parse(llRo[4]!) as { ro: string[]; rw: string[] };
      expect(llRoCfg.rw).not.toContain(v4Wt);
      expect(llRoCfg.ro).not.toContain(v4Wt);
      expect(llRoCfg.ro).not.toContain(kubeDirect);
      expect(llRoCfg.ro).not.toContain(kubeNested);
      expect(llRoCfg.ro).not.toContain(v4WtSub);
      expect(llRoCfg.ro).toContain(safeDirect);

      // 1c. Live Landlock execution (when available on host)
      const llBackend = detectLandlockBackend();
      if (llBackend !== null) {
        const llLiveCmd = buildLandlockWrappedCommand(
          [
            '/bin/sh',
            '-c',
            [
              `cat "${safeDirect}"`,
              `cat "${safeNested}"`,
              `cat "${kubeDirect}" 2>/dev/null; r_kd=$?`,
              `cat "${kubeNested}" 2>/dev/null; r_kn=$?`,
              'printf "|%s|%s" "$r_kd" "$r_kn"',
            ].join('; '),
          ],
          {
            python3Path: llBackend.python3Path,
            abiVersion: llBackend.abiVersion,
            cwd: v4Wt,
            homeDir: fakeHome,
            privateTmpDir: join(base, 'tmp-live-ll'),
          },
        );
        const proc = Bun.spawn(llLiveCmd, { cwd: v4Wt, stdout: 'pipe', stderr: 'pipe' });
        const stdout = await new Response(proc.stdout).text();
        await proc.exited;
        expect(stdout).toMatch(/^safe-direct-datasafe-nested-data\|[1-9]\|[1-9]$/);
      }

      // 1d. Live bwrap execution (when available on host): kube files inside v4Wt are covered with /dev/null
      if (detectBubblewrapPath() !== null) {
        const bwrapRes = await runContained(
          [
            '/bin/sh',
            '-c',
            [
              `cat "${safeDirect}"`,
              `cat "${safeNested}"`,
              `test ! -s "${kubeDirect}"; r_kd=$?`,
              `test ! -s "${kubeNested}"; r_kn=$?`,
              `echo pwn > "${kubeDirect}" 2>/dev/null; r_kw=$?`,
              `echo pwn > "${kubeNested}" 2>/dev/null; r_knw=$?`,
              'printf "|%s|%s|%s|%s" "$r_kd" "$r_kn" "$r_kw" "$r_knw"',
            ].join('; '),
          ],
          {
            cwd: v4Wt,
            useBubblewrap: true,
          },
        );
        expect(bwrapRes.sandboxedWithBwrap).toBe(true);
        expect(bwrapRes.stdout).toMatch(/^safe-direct-datasafe-nested-data\|0\|0\|[1-9]\|[1-9]$/);
        expect(readFileSync(kubeDirect, 'utf8')).toBe('kube-direct-secret');
        expect(readFileSync(kubeNested, 'utf8')).toBe('kube-nested-secret');
      }

      // Case 2: GNUPGHOME = v4Wt (or ancestor v4WtRoot) or DOCKER_CONFIG = v4Wt MUST be refused outright
      delete process.env['KUBECONFIG'];
      for (const [envKey, envVal] of [
        ['GNUPGHOME', v4Wt],
        ['GNUPGHOME', v4WtRoot],
        ['DOCKER_CONFIG', v4Wt],
      ] as const) {
        delete process.env['GNUPGHOME'];
        delete process.env['DOCKER_CONFIG'];
        process.env[envKey] = envVal;

        expect(() =>
          buildLandlockWrappedCommand(['/bin/true'], {
            python3Path: '/usr/bin/python3',
            abiVersion: 4,
            cwd: v4Wt,
            homeDir: fakeHome,
            privateTmpDir: join(base, 'tmp-refuse'),
          }),
        ).toThrow(/Refused to sandbox command with working directory inside sensitive path/);

        if (detectBubblewrapPath() !== null || detectLandlockBackend() !== null) {
          expect(() =>
            wrapContainedCommand(['/bin/true'], {
              cwd: v4Wt,
              useBubblewrap: true,
            }),
          ).toThrow(/Refused to sandbox command with working directory inside sensitive path/);
        }
      }
    } finally {
      if (origHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = origHome;
      if (origKube === undefined) delete process.env['KUBECONFIG'];
      else process.env['KUBECONFIG'] = origKube;
      if (origGnupg === undefined) delete process.env['GNUPGHOME'];
      else process.env['GNUPGHOME'] = origGnupg;
      if (origDocker === undefined) delete process.env['DOCKER_CONFIG'];
      else process.env['DOCKER_CONFIG'] = origDocker;
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('isDisallowedWindowsUncHostOrShare blocks canonical and alternate IPv4/IPv6 loopback and unspecified encodings', () => {
    for (const server of [
      '--0001.ipv6-literal.net',
      '0-0--1.ipv6-literal.net',
      '0-0-0-0-0-ffff-7f00-0001.ipv6-literal.net',
      '--127.0.0.1.ipv6-literal.net',
      '--1seth0.ipv6-literal.net',
      '017700000001',
      '0x0',
      '0.0',
      '127.0x0.0.1',
      '::0001',
      '0:0:0:0:0:ffff:7f00:0001',
      '::127.0.0.1',
      '::0.0.0.1',
      '::ffff:0.0.0.0',
    ]) {
      expect(isDisallowedWindowsUncHostOrShare(server, 'share'), `expected disallowed UNC server: ${server}`).toBe(true);
    }

    // Benign remote non-loopback UNC servers with non-admin shares remain allowed
    expect(isDisallowedWindowsUncHostOrShare('fileserver.corp.example', 'share')).toBe(false);
    expect(isDisallowedWindowsUncHostOrShare('192.168.1.50', 'share')).toBe(false);
    expect(isDisallowedWindowsUncHostOrShare('2001-db8--1.ipv6-literal.net', 'share')).toBe(false);
    // Administrative `$` shares remain blocked even on remote servers
    expect(isDisallowedWindowsUncHostOrShare('fileserver.corp.example', 'C$')).toBe(true);
  });

  test('matchesForbiddenSystemPath and assertSafeWorkspaceDir reject Windows trailing-dot, trailing-space, ADS, and .. traversal variants of system roots', () => {
    for (const forbidden of [
      'C:\\Windows.',
      'C:\\Windows .',
      'C:\\Windows.\\System32',
      'C:\\Windows:stream',
      'C:\\Program Files.',
      'C:\\Program Files (x86).\\Foo',
      'C:\\Users.',
      'C:\\foo\\..\\Windows\\System32',
      'C:\\Users\\alice\\..',
      'C:\\foo\\..',
    ]) {
      expect(matchesForbiddenSystemPath(forbidden, true), `expected forbidden system path: ${forbidden}`).toBe(true);
      expect(() => assertSafeWorkspaceDir(forbidden), `expected assertSafeWorkspaceDir to throw for: ${forbidden}`).toThrow(/system root/i);
    }

    // Benign Windows user project paths remain allowed
    expect(matchesForbiddenSystemPath('C:\\Users\\alice\\project', true)).toBe(false);
    expect(matchesForbiddenSystemPath('D:\\work\\repo', true)).toBe(false);
  });

  test('matchesForbiddenSystemPath and assertSafeWorkspaceDir normalize Windows UNC subpath dot/dotdot/ADS traversal', () => {
    for (const forbiddenUnc of [
      '\\\\fileserver\\share',
      '\\\\fileserver\\share\\',
      '\\\\fileserver\\share\\.',
      '\\\\fileserver\\share\\..',
      '\\\\fileserver\\share\\foo\\..',
      '\\\\fileserver\\share\\foo\\..\\..',
      '\\\\fileserver\\share\\foo\\..\\.',
      '\\\\fileserver\\share\\.:stream',
      '//fileserver/share/foo/..',
      '//fileserver/share/.',
      '//fileserver/share/..',
      '\\\\?\\UNC\\fileserver\\share\\foo\\..',
      '\\\\?\\UNC\\fileserver\\share\\.',
    ]) {
      expect(matchesForbiddenSystemPath(forbiddenUnc, true), `expected forbidden UNC path: ${forbiddenUnc}`).toBe(true);
      expect(() => assertSafeWorkspaceDir(forbiddenUnc), `expected assertSafeWorkspaceDir to throw for: ${forbiddenUnc}`).toThrow(/system root/i);
    }

    // Legitimate nested remote UNC project paths remain allowed
    expect(matchesForbiddenSystemPath('\\\\fileserver\\share\\projects\\app', true)).toBe(false);
    expect(matchesForbiddenSystemPath('//fileserver/share/projects/app', true)).toBe(false);
    expect(matchesForbiddenSystemPath('\\\\fileserver\\share\\foo\\..\\projects\\app', true)).toBe(false);
  });

  test('isDisallowedWindowsUncHostOrShare and matchesForbiddenSystemPath reject Windows WebDAV @SSL/@port UNC hosts', () => {
    for (const webdavUnc of [
      '\\\\localhost@80\\DavWWWRoot\\sub',
      '\\\\127.0.0.1@SSL\\DavWWWRoot\\sub',
      '\\\\localhost@SSL@443\\share\\sub',
      '\\\\0--1.ipv6-literal.net@80\\share\\sub',
      '//localhost@80/DavWWWRoot/sub',
      '\\\\?\\UNC\\127.0.0.1@SSL\\DavWWWRoot\\sub',
    ]) {
      expect(matchesForbiddenSystemPath(webdavUnc, true), `expected forbidden WebDAV UNC path: ${webdavUnc}`).toBe(true);
      expect(() => assertSafeWorkspaceDir(webdavUnc), `expected assertSafeWorkspaceDir to throw for: ${webdavUnc}`).toThrow(/system root/i);
    }
    expect(isDisallowedWindowsUncHostOrShare('localhost@80', 'DavWWWRoot')).toBe(true);
    expect(isDisallowedWindowsUncHostOrShare('127.0.0.1@SSL', 'DavWWWRoot')).toBe(true);
    expect(isDisallowedWindowsUncHostOrShare('fileserver.corp.example@443', 'share')).toBe(true);
  });
});
