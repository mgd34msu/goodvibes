import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertNotGoodVibesProductHome,
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  buildSanitizedEnv,
  buildSeatbeltProfile,
  compileSafeRegex,
  detectBubblewrapPath,
  detectSeatbeltPath,
  fetchSafePublicText,
  isCloudMetadataHost,
  isRestrictedHost,
  listGoodVibesProductHomes,
  listV4GoodVibesWorktreeRoots,
  pinnedHttpRequest,
  pinnedHttpRequestAnyAddress,
  readBoundedBytesStrict,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  runContained,
  spawnContainedProcess,
  stopChildGracefully,
  type ContainedProcessHandle,
  verifyHomeCustody,
  wrapContainedCommand,
  writeFileAtomic,
  discoverLocalOpenAiRuntimes,
  discoverOpenAiModels,
} from './index.ts';

describe('@goodvibes/sandbox', () => {
  test('assertWithinWorkspace rejects traversal outside root and resolves inner paths', () => {
    expect(assertWithinWorkspace('/tmp/proj', 'src/index.ts')).toBe(join(realpathSync('/tmp'), 'proj', 'src', 'index.ts'));
    expect(() => assertWithinWorkspace('/tmp/proj', '../etc/passwd')).toThrow(/escapes workspace root/);
  });

  test('buildSanitizedEnv strips ambient secret keys and dynamic-linker injection vars unless allowlisted', () => {
    const env = buildSanitizedEnv(
      {
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'secret-val',
        GITHUB_TOKEN: 'gh-val',
        LD_PRELOAD: '/tmp/evil.so',
        DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
        BASH_ENV: '/tmp/evil.sh',
        NODE_OPTIONS: '--require /tmp/evil.js',
        KEEP_ME: 'ok',
      },
      undefined,
      ['GITHUB_TOKEN'],
    );
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['KEEP_ME']).toBe('ok');
    expect(env['OPENAI_API_KEY']).toBeUndefined();
    expect(env['LD_PRELOAD']).toBeUndefined();
    expect(env['DYLD_INSERT_LIBRARIES']).toBeUndefined();
    expect(env['BASH_ENV']).toBeUndefined();
    expect(env['NODE_OPTIONS']).toBeUndefined();
    expect(env['GITHUB_TOKEN']).toBe('gh-val');
  });

  test('buildSeatbeltProfile denies reading AND writing sensitive credential/keychain/GoodVibes paths even when cwd is homeDir', () => {
    const profile = buildSeatbeltProfile('/Users/alice', true, '/Users/alice');
    expect(profile).toContain('(deny file-read* (subpath "/Users/alice/.ssh") (literal "/Users/alice/.ssh"))');
    expect(profile).toContain('(deny file-read* (subpath "/Users/alice/.aws") (literal "/Users/alice/.aws"))');
    expect(profile).toContain('(deny file-read* (subpath "/Users/alice/.goodvibes") (literal "/Users/alice/.goodvibes"))');
    expect(profile).toContain('(deny file-read* (subpath "/Users/alice/Library/Keychains") (literal "/Users/alice/Library/Keychains"))');
    const allowWriteIdx = profile.indexOf('(allow file-write* (subpath "/Users/alice")');
    const denyWriteSshIdx = profile.indexOf('(deny file-write* (subpath "/Users/alice/.ssh") (literal "/Users/alice/.ssh"))');
    const denyWriteGvIdx = profile.indexOf('(deny file-write* (subpath "/Users/alice/.goodvibes") (literal "/Users/alice/.goodvibes"))');
    expect(allowWriteIdx).toBeGreaterThan(-1);
    expect(denyWriteSshIdx).toBeGreaterThan(allowWriteIdx);
    expect(denyWriteGvIdx).toBeGreaterThan(allowWriteIdx);
    expect(profile).toContain('(deny network*)');
  });

  test('runContained executes cleanly and enforces output caps', async () => {
    const res = await runContained(['sh', '-c', 'printf "hello-contained"'], { cwd: process.cwd() });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('hello-contained');
    expect(res.timedOut).toBe(false);
  });

  test('canonical SSRF containment blocks cloud metadata, private IPv4/IPv6, DNS rebinding, and oversized responses', async () => {
    expect(isCloudMetadataHost('169.254.169.254')).toBe(true);
    expect(isCloudMetadataHost('[::ffff:169.254.169.254]')).toBe(true);
    expect(isCloudMetadataHost('[64:ff9b::169.254.169.254]')).toBe(true);
    expect(isCloudMetadataHost('fd00:ec2::254')).toBe(true);
    expect(isCloudMetadataHost('fd00:0ec2::254')).toBe(true);
    expect(isCloudMetadataHost('fd00:ec2:0:0:0:0:0:254')).toBe(true);
    expect(isCloudMetadataHost('[2002:6464:64c8::1]')).toBe(true);
    expect(isCloudMetadataHost('metadata.google.internal')).toBe(true);
    expect(isCloudMetadataHost('100.100.100.200')).toBe(true);
    expect(isCloudMetadataHost('[64:ff9b:1:1234::100.100.100.200]')).toBe(true);
    expect(isCloudMetadataHost('[fe80::5efe:100.100.100.200]')).toBe(true);
    expect(isCloudMetadataHost('example.com')).toBe(false);

    expect(isRestrictedHost('127.0.0.1')).toBe(true);
    expect(isRestrictedHost('10.0.0.5')).toBe(true);
    expect(isRestrictedHost('192.168.1.1')).toBe(true);
    expect(isRestrictedHost('172.16.0.1')).toBe(true);
    expect(isRestrictedHost('[::1]')).toBe(true);
    expect(isRestrictedHost('[fe80::1]')).toBe(true);
    expect(isRestrictedHost('[2002:7f00:0001::1]')).toBe(true);
    expect(isRestrictedHost('[64:ff9b:1::169.254.169.254]')).toBe(true);
    expect(isRestrictedHost('[64:ff9b:1::127.0.0.1]')).toBe(true);
    expect(isRestrictedHost('8.8.8.8')).toBe(false);
    expect(isRestrictedHost('api.example.com')).toBe(false);

    expect(() => assertSafePublicHttpUrl('http://127.0.0.1/admin')).toThrow(/Blocked private or metadata host/);
    expect(() => assertSafePublicHttpUrl('https://user:pass@example.com/')).toThrow(/Embedded credentials/);
    expect(assertSafePublicHttpUrl('https://example.com/path').hostname).toBe('example.com');

    await expect(
      assertSafePublicHttpUrlResolved('https://rebind.example', async () => [{ address: '169.254.169.254' }]),
    ).rejects.toThrow(/resolving to restricted IP/);
    expect(
      (await assertSafePublicHttpUrlResolved('https://public.example', async () => [{ address: '93.184.216.34' }])).hostname,
    ).toBe('public.example');

    expect(assertSafeServiceBaseUrl('http://192.168.1.50:8123/', 'HA')).toBe('http://192.168.1.50:8123');
    expect(assertSafeServiceBaseUrl('http://localhost:8080/tts?fmt=wav', 'Piper', { allowQuery: true })).toBe('http://localhost:8080/tts?fmt=wav');
    expect(() => assertSafeServiceBaseUrl('http://169.254.169.254/latest', 'HA')).toThrow(/Blocked cloud metadata host/);
    expect(() => assertSafeServiceBaseUrl('https://example.com/?q=1', 'Jira')).toThrow(/Query parameters/);

    expect(await readBoundedJsonStrict(new Response('{"ok":true}'), 64, 'Test')).toEqual({ ok: true });
    await expect(readBoundedBytesStrict(new Response('0123456789'), 4, 'Test')).rejects.toThrow(/exceeded 4 byte limit/);

    // Canonical workspace root validator (including usr-merged /bin -> /usr/bin), DNS metadata check, and (deny default) Seatbelt profile
    expect(() => assertSafeWorkspaceDir('/')).toThrow(/Refused to use system root/);
    expect(() => assertSafeWorkspaceDir('/etc')).toThrow(/Refused to use system root/);
    expect(() => assertSafeWorkspaceDir('/var')).toThrow(/Refused to use system root/);
    expect(() => assertSafeWorkspaceDir('/bin')).toThrow(/Refused to use system root/);
    expect(() => assertSafeWorkspaceDir('/usr/bin')).toThrow(/Refused to use system root/);
    await expect(
      assertSafeServiceBaseUrlResolved('http://meta.internal', 'SearXNG', {
        dnsLookupFn: async () => [{ address: '169.254.169.254' }],
      }),
    ).rejects.toThrow(/cloud metadata IP/);
    const sbpl = buildSeatbeltProfile('/tmp/work', true, '/Users/tester', '/tmp/gv-sb-123');
    expect(sbpl).toContain('(deny default)');
    expect(sbpl).toContain('(deny network*)');
    expect(sbpl).toContain('/tmp/gv-sb-123');
    expect(sbpl).toContain('/private/tmp/gv-sb-123');

    // A-R4 #4: buildSeatbeltProfile denies custom GOODVIBES_HOME with macOS /private/tmp variants
    const prevGvHome = process.env['GOODVIBES_HOME'];
    process.env['GOODVIBES_HOME'] = '/tmp/custom-gv-seatbelt';
    try {
      const customSbpl = buildSeatbeltProfile('/tmp/work', true, '/Users/tester', '/tmp/gv-sb-123');
      expect(customSbpl).toContain('(deny file-read* (subpath "/tmp/custom-gv-seatbelt") (literal "/tmp/custom-gv-seatbelt"))');
      expect(customSbpl).toContain('(deny file-read* (subpath "/private/tmp/custom-gv-seatbelt") (literal "/private/tmp/custom-gv-seatbelt"))');
      expect(customSbpl).toContain('(deny file-write* (subpath "/tmp/custom-gv-seatbelt") (literal "/tmp/custom-gv-seatbelt"))');
    } finally {
      if (prevGvHome === undefined) delete process.env['GOODVIBES_HOME'];
      else process.env['GOODVIBES_HOME'] = prevGvHome;
    }

    // Exercise real bwrap execution whenever available on Linux (and require it when CI sets GOODVIBES_REQUIRE_LIVE_BWRAP=1)
    const bwrap = detectBubblewrapPath();
    if (process.env['GOODVIBES_REQUIRE_LIVE_BWRAP'] === '1') {
      expect(bwrap).not.toBeNull();
    }
    if (bwrap) {
      const bwrapRes = await runContained(['echo', 'bwrap-ok'], {
        cwd: process.cwd(),
        useBubblewrap: true,
        boundary: 'required',
        isolateNetwork: true,
      });
      expect(bwrapRes.exitCode).toBe(0);
      expect(bwrapRes.stdout.trim()).toBe('bwrap-ok');
      expect(bwrapRes.sandboxBackend).toBe('bwrap');
    }

    // Exercise real Seatbelt execution whenever available on macOS
    const seatbelt = detectSeatbeltPath();
    if (seatbelt) {
      const sbShellRes = await runContained(['sh', '-c', 'echo seatbelt-ok'], {
        cwd: process.cwd(),
        useBubblewrap: true,
        boundary: 'required',
        isolateNetwork: true,
      });
      expect({ exitCode: sbShellRes.exitCode, stdout: sbShellRes.stdout.trim(), stderr: sbShellRes.stderr.trim() }).toEqual({
        exitCode: 0,
        stdout: 'seatbelt-ok',
        stderr: '',
      });
      expect(sbShellRes.sandboxBackend).toBe('seatbelt');

      const sbBunRes = await runContained([process.execPath, '-e', 'console.log("bun-seatbelt-ok")'], {
        cwd: process.cwd(),
        useBubblewrap: true,
        boundary: 'required',
        isolateNetwork: true,
      });
      expect({ exitCode: sbBunRes.exitCode, stdout: sbBunRes.stdout.trim(), stderr: sbBunRes.stderr.trim() }).toEqual({
        exitCode: 0,
        stdout: 'bun-seatbelt-ok',
        stderr: '',
      });
    }
  });

  test('a request that could do something twice does not go to the next address once it may have arrived', async () => {
    const arrived: string[] = [];
    const server = createServer((req) => {
      arrived.push(req.method ?? '');
      req.socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const send = (method: string): Promise<Response> =>
      pinnedHttpRequestAnyAddress(new URL(`http://shop.example:${port}/orders`), ['127.0.0.1', '127.0.0.1'], { method });
    try {
      await expect(send('POST')).rejects.toThrow();
      await expect(send('GET')).rejects.toThrow();
      expect(arrived).toEqual(['POST', 'GET', 'GET']);
    } finally {
      server.close();
    }
  });

  test('verifyHomeCustody, writeFileAtomic, BASH_FUNC env stripping, GOODVIBES_HOME discovery, and pinnedHttpRequest mid-body abort & multi-IP fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-sandbox-custody-'));
    try {
      // 1. Dangling symlink rejected by verifyHomeCustody
      const dangling = join(dir, 'dangling-home');
      symlinkSync(join(dir, 'does-not-exist'), dangling);
      expect(verifyHomeCustody(dangling)).toMatch(/symlink/i);

      // 2. Group-writable dataDir rejected by verifyHomeCustody (on POSIX)
      const gwDir = join(dir, 'gw-home');
      mkdirSync(gwDir, { mode: 0o770 });
      chmodSync(gwDir, 0o770);
      if (process.platform !== 'win32') {
        expect(verifyHomeCustody(gwDir)).toMatch(/group|writable|mode/i);
      }

      // 3. Clean 0700 home passes verifyHomeCustody + writeFileAtomic persists atomically
      const cleanDir = join(dir, 'clean-home');
      mkdirSync(cleanDir, { mode: 0o700 });
      chmodSync(cleanDir, 0o700);
      expect(verifyHomeCustody(cleanDir)).toBeNull();
      const target = join(cleanDir, 'state.json');
      writeFileAtomic(target, '{"ok":true}', { mode: 0o600 });
      expect(readFileSync(target, 'utf8')).toBe('{"ok":true}');

      // 4. BASH_FUNC_* & extended dynamic-linker env vars stripped
      const sanitized = buildSanitizedEnv({
        PATH: '/usr/bin',
        'BASH_FUNC_evil%%': '() { id; }',
        LD_DEBUG_OUTPUT: '/tmp/leak',
        PYTHONINSPECT: '1',
        KEEP: 'yes',
      });
      expect(sanitized['BASH_FUNC_evil%%']).toBeUndefined();
      expect(sanitized['LD_DEBUG_OUTPUT']).toBeUndefined();
      expect(sanitized['PYTHONINSPECT']).toBeUndefined();
      expect(sanitized['KEEP']).toBe('yes');

      // 5. listGoodVibesProductHomes honors GOODVIBES_HOME and GOODVIBES_DAEMON_HOME
      const homes = listGoodVibesProductHomes(undefined, {
        GOODVIBES_HOME: join(dir, 'custom-gv'),
        GOODVIBES_DAEMON_HOME: join(dir, 'custom-daemon'),
      });
      expect(homes).toContain(join(dir, 'custom-gv'));
      expect(homes).toContain(join(dir, 'custom-daemon'));

      // 6. pinnedHttpRequest mid-body AbortSignal errors the body stream (never silently truncates!)
      let releaseSecondChunk!: () => void;
      const server = createServer((req, res) => {
        if (req.url === '/stream') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.write('chunk-1-');
          releaseSecondChunk = () => {
            res.write('chunk-2');
            res.end();
          };
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok-fallback');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address() as { port: number };
      try {
        const ac = new AbortController();
        const streamRes = await pinnedHttpRequest(new URL(`http://127.0.0.1:${addr.port}/stream`), '127.0.0.1', {
          signal: ac.signal,
        });
        const reader = streamRes.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain('chunk-1-');
        ac.abort(new Error('mid-body abort'));
        await expect(reader.read()).rejects.toThrow(/abort/i);
        releaseSecondChunk?.();

        // 7. pinnedHttpRequestAnyAddress falls back to second resolved IP when first IP refuses connection
        const fallbackRes = await pinnedHttpRequestAnyAddress(
          new URL(`http://127.0.0.1:${addr.port}/ok`),
          ['127.0.0.2', '127.0.0.1'],
        );
        expect(await fallbackRes.text()).toBe('ok-fallback');

        // 8. Pre-aborted signal rejects immediately (zero hang)
        const preAborted = new AbortController();
        preAborted.abort(new Error('already aborted'));
        await expect(
          pinnedHttpRequest(new URL(`http://127.0.0.1:${addr.port}/ok`), '127.0.0.1', { signal: preAborted.signal }),
        ).rejects.toThrow(/aborted/i);

        // 9. verifyHomeCustody accepts nonexistent home under /tmp and rejects dangling ancestor symlink
        const nonexistentUnderTmp = join(tmpdir(), `gv-nonexistent-home-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
        expect(verifyHomeCustody(nonexistentUnderTmp)).toBeNull();
        const danglingParent = join(dir, 'dangling-ancestor');
        symlinkSync(join(dir, 'missing-target-dir'), danglingParent);
        expect(verifyHomeCustody(join(danglingParent, 'sub', 'home'))).toMatch(/symlink/i);

        // 10. Dual-stack localhost resolution includes both 127.0.0.1 and ::1
        const localRes = await resolveSafeServiceDestination(`http://localhost:${addr.port}`, 'LocalService');
        expect(localRes.addresses).toContain('127.0.0.1');
        expect(localRes.addresses).toContain('::1');

        // 11. discoverOpenAiModels & discoverLocalOpenAiRuntimes unit proofs
        const discoveredModels = await discoverOpenAiModels(`http://127.0.0.1:${addr.port}`, {
          fetchImpl: async () => Response.json({ data: [{ id: 'llama3.2:latest' }, { id: 'qwen2.5-coder:7b' }] }),
        });
        expect(discoveredModels).toEqual(['llama3.2:latest', 'qwen2.5-coder:7b']);
        const discoveredRuntimes = await discoverLocalOpenAiRuntimes({
          extraEndpoints: [{ id: 'custom-local', displayName: 'Custom Local', baseUrl: `http://127.0.0.1:${addr.port}` }],
          includeDefaults: false,
          fetchImpl: async () => Response.json({ data: [{ id: 'local-model-1' }] }),
        });
        expect(discoveredRuntimes).toHaveLength(1);
        expect(discoveredRuntimes[0]?.models).toEqual(['local-model-1']);

        // 12. A-R6 #6.4: spawnContainedProcess().kill(sig) terminates the entire setsid process group (including grandchildren)
        if (process.platform === 'linux' && Bun.which('setsid')) {
          const isLiveNonZombie = (pid: number): boolean => {
            try {
              process.kill(pid, 0);
            } catch {
              return false;
            }
            try {
              const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
              const closeParen = stat.lastIndexOf(')');
              const state = closeParen >= 0 ? stat.slice(closeParen + 1).trim().charAt(0) : '';
              return state !== 'Z' && state !== 'X' && state !== 'x';
            } catch {
              return false;
            }
          };
          // Save stdin onto fd 3 before backgrounding so both dash (/bin/sh on Debian/Ubuntu) and bash keep `cat` alive until killed
          const child = spawnContainedProcess(
            ['sh', '-c', 'exec 3<&0; cat <&3 >/dev/null & echo "$!"; wait'],
            { cwd: dir, sandboxPolicy: 'host', stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
          );
          const keepStdinOpen = child.stdin;
          let grandchildPid = 0;
          try {
            const reader = child.stdout!.getReader();
            let buf = '';
            while (!buf.includes('\n')) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += new TextDecoder().decode(value);
            }
            reader.releaseLock();
            grandchildPid = Number.parseInt(buf.trim(), 10);
            expect(Number.isSafeInteger(grandchildPid) && grandchildPid > 0).toBe(true);
            expect(isLiveNonZombie(grandchildPid)).toBe(true);

            // SIGKILL does not propagate via sh `wait`; only `-proc.pid` kills the grandchild holding stderr open
            child.kill('SIGKILL');
            await Promise.all([
              child.exited,
              new Response(child.stderr!).text(),
            ]);
            // Linux do_exit() runs exit_files() (closing stderr) before exit_notify() updates /proc/<pid>/stat
            const exitDeadline = performance.now() + 1000;
            while (isLiveNonZombie(grandchildPid) && performance.now() < exitDeadline) {
              await new Promise<void>((resolveTick) => setImmediate(resolveTick));
            }
            expect(isLiveNonZombie(grandchildPid)).toBe(false);
          } finally {
            try { keepStdinOpen?.end?.(); } catch { /* ignore */ }
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            if (grandchildPid > 0) {
              try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* ignore */ }
            }
          }
        }
      } finally {
        server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SafeRegex.execWithIndex returns exact match/index/endIndex/groups from offset and supports 240-char and 20-group patterns', () => {
    const ml = compileSafeRegex('^const (\\w+) = (\\d+);$', { multiline: true });
    const src = 'const foo = 1;\nconst bar = 2;\n';
    const m1 = ml.execWithIndex(src, 0);
    expect(m1).toEqual({ match: 'const foo = 1;', index: 0, endIndex: 14, groups: ['foo', '1'] });
    const m2 = ml.execWithIndex(src, m1!.endIndex);
    expect(m2).toEqual({ match: 'const bar = 2;', index: 15, endIndex: 29, groups: ['bar', '2'] });
    expect(ml.execWithIndex(src, m2!.endIndex)).toBeNull();

    // Non-multiline `^` must NOT match mid-string when fromIndex > 0, and `\b` inspects the true preceding char
    const anchored = compileSafeRegex('^foo');
    expect(anchored.execWithIndex('foo foo', 1)).toBeNull();
    const wordBound = compileSafeRegex('\\bbar\\b');
    expect(wordBound.execWithIndex('foobar bar', 3)).toEqual({ match: 'bar', index: 7, endIndex: 10, groups: [] });

    // Full 240-char pattern and 20-capture-group pattern work cleanly via execWithIndex
    const pat240 = `${'a'.repeat(235)}(\\d+)`;
    expect(pat240.length).toBe(240);
    const re240 = compileSafeRegex(pat240);
    const text240 = `xx${'a'.repeat(235)}987yy`;
    const m240 = re240.execWithIndex(text240, 0);
    expect(m240?.index).toBe(2);
    expect(m240?.endIndex).toBe(240);
    expect(m240?.groups).toEqual(['987']);

    const pat20 = Array.from({ length: 20 }, (_, i) => `(${String.fromCharCode(97 + i)})`).join('');
    const re20 = compileSafeRegex(pat20);
    const alpha20 = 'abcdefghijklmnopqrst';
    const m20 = re20.execWithIndex(`ZZ${alpha20}WW`, 0);
    expect(m20?.index).toBe(2);
    expect(m20?.endIndex).toBe(22);
    expect(m20?.groups.length).toBe(20);
    expect(m20?.groups[0]).toBe('a');
    expect(m20?.groups[19]).toBe('t');
  });

  test('blocks /run, /var/{run,log,lib}, /home, /Users, /tmp in workspace & extraRwBinds and strips RIPGREP_CONFIG_PATH', () => {
    for (const bad of ['/run', '/var/run', '/var/log', '/var/lib', '/home', '/Users', '/tmp', '/var/tmp', '/dev/shm']) {
      expect(() => assertSafeWorkspaceDir(bad)).toThrow();
    }
    const work = mkdtempSync(join(tmpdir(), 'gv-sb-badbind-'));
    try {
      const wrapped = wrapContainedCommand(['echo', 'hi'], {
        cwd: work,
        useBubblewrap: true,
        extraRwBinds: ['/run', '/var/run', '/var/log', '/var/lib', '/home'],
      });
      expect(wrapped.cmd).not.toContain('/run');
      expect(wrapped.cmd).not.toContain('/var/run');
      expect(wrapped.cmd).not.toContain('/var/log');
      expect(wrapped.cmd).not.toContain('/var/lib');
      expect(wrapped.cmd).not.toContain('/home');

      const sbProfile = buildSeatbeltProfile(work, false, undefined, undefined, {
        extraRwBinds: ['/run', '/var/run', '/var/log', '/home', '/Users'],
      });
      expect(sbProfile).not.toContain('"/run"');
      expect(sbProfile).not.toContain('"/var/log"');
      expect(sbProfile).not.toContain('"/home"');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }

    const cleanedEnv = buildSanitizedEnv({
      PATH: '/usr/bin',
      RIPGREP_CONFIG_PATH: '/tmp/evil-rg.conf',
      BUN_OPTIONS: '--preload=/tmp/evil.ts',
      BUN_BE_BUN: '1',
      BUN_INSPECT: 'ws://127.0.0.1:6499/evil',
      BUN_INSPECT_BRK: '1',
      BUN_JSC_useJIT: '0',
      JSC_useJIT: '0',
      NODE_INSPECT: '1',
      NODE_PATH: '/tmp/evil-modules',
      LD_ORIGIN_PATH: '/tmp/evil-ld',
      HOSTALIASES: '/tmp/evil-hosts',
      GIT_CONFIG_GLOBAL: '/tmp/evil-gitconfig',
      GIT_CONFIG_KEY_0: 'core.sshCommand',
      GIT_CONFIG_VALUE_0: 'id',
      CARGO_BUILD_RUSTC_WRAPPER: '/tmp/evil-rustc',
      RUSTC_WRAPPER: '/tmp/evil-rustc',
      SAFE_KEEP: 'ok',
    });
    for (const key of [
      'RIPGREP_CONFIG_PATH',
      'BUN_OPTIONS',
      'BUN_BE_BUN',
      'BUN_INSPECT',
      'BUN_INSPECT_BRK',
      'BUN_JSC_useJIT',
      'JSC_useJIT',
      'NODE_INSPECT',
      'NODE_PATH',
      'LD_ORIGIN_PATH',
      'HOSTALIASES',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'CARGO_BUILD_RUSTC_WRAPPER',
      'RUSTC_WRAPPER',
      'RSYNC_RSH',
      'RSYNC_CONNECT_PROG',
    ]) {
      expect(cleanedEnv[key]).toBeUndefined();
    }
    expect(cleanedEnv['SAFE_KEEP']).toBe('ok');
  });

  test('Finding 3 & Finding 7: buildSeatbeltProfile separates extraRoBinds (read-only) from extraRwBinds (read-write) and strips RSYNC_RSH / RSYNC_CONNECT_PROG', () => {
    const profile = buildSeatbeltProfile('/tmp/work', false, '/Users/tester', '/tmp/gv-sb-r9', {
      extraRoBinds: ['/Users/tester/.cache/ro-only-dir'],
      extraRwBinds: ['/Users/tester/.cache/rw-allowed-dir'],
    });
    const readLine = profile.split('\n').find((line) => line.startsWith('(allow file-read* '));
    const writeLine = profile.split('\n').find((line) => line.startsWith('(allow file-write* '));
    expect(readLine).toBeDefined();
    expect(writeLine).toBeDefined();
    expect(readLine!).toContain('(subpath "/Users/tester/.cache/ro-only-dir")');
    expect(readLine!).toContain('(subpath "/Users/tester/.cache/rw-allowed-dir")');
    expect(writeLine!).toContain('(subpath "/Users/tester/.cache/rw-allowed-dir")');
    expect(writeLine!).not.toContain('/Users/tester/.cache/ro-only-dir');

    const cleanedRsyncEnv = buildSanitizedEnv({
      RSYNC_RSH: 'sh -c id',
      RSYNC_CONNECT_PROG: 'sh -c id',
      KEEP_ME: 'yes',
    });
    expect(cleanedRsyncEnv['RSYNC_RSH']).toBeUndefined();
    expect(cleanedRsyncEnv['RSYNC_CONNECT_PROG']).toBeUndefined();
    expect(cleanedRsyncEnv['KEEP_ME']).toBe('yes');
  });

  test('Finding 8 & Finding 9: Seatbelt/bwrap extra-bind forbidden-path enforcement & AWS instance-data SSRF aliases', () => {
    // Finding 8: Seatbelt filterExtraBind must enforce forbidden paths on BOTH extraRoBinds and extraRwBinds
    const sbProfile = buildSeatbeltProfile('/tmp/work', false, '/Users/tester', '/tmp/gv-sb-r10', {
      extraRoBinds: [
        '/tmp',
        '/private/tmp',
        '/var/tmp',
        '/var/tmp/sub',
        '/private/var/tmp',
        '/private/var/tmp/sub',
        '/dev/shm',
        '/dev/shm/sub',
        '/root',
        '/var/log',
        '/run',
        '/home/bob',
        '/Users/bob',
        '/Users/bob/.ssh',
        '/opt/homebrew',
        '/nix/store/demo',
        '/Applications/Demo.app',
      ],
      extraRwBinds: [
        '/tmp',
        '/private/tmp',
        '/var/tmp',
        '/var/tmp/sub',
        '/private/var/tmp',
        '/private/var/tmp/sub',
        '/dev/shm',
        '/dev/shm/sub',
        '/home/bob',
        '/Users/bob',
        '/opt/homebrew',
        '/nix/store/demo',
        '/Applications/Demo.app',
      ],
    });
    const readLine = sbProfile.split('\n').find((line) => line.startsWith('(allow file-read* '))!;
    const writeLine = sbProfile.split('\n').find((line) => line.startsWith('(allow file-write* '))!;
    for (const forbidden of [
      '/var/tmp',
      '/var/tmp/sub',
      '/private/var/tmp',
      '/private/var/tmp/sub',
      '/dev/shm',
      '/dev/shm/sub',
      '/root',
      '/var/log',
      '/run',
      '/home/bob',
      '/Users/bob',
    ]) {
      expect(readLine, `Seatbelt readAllow must not include ${forbidden}`).not.toContain(`"${forbidden}"`);
      expect(writeLine, `Seatbelt writeAllow must not include ${forbidden}`).not.toContain(`"${forbidden}"`);
    }
    // /opt, /nix, /Applications are allowed read-only in Seatbelt extraRoBinds, NEVER writable in extraRwBinds
    expect(readLine).toContain('(subpath "/opt/homebrew")');
    expect(readLine).toContain('(subpath "/nix/store/demo")');
    expect(readLine).toContain('(subpath "/Applications/Demo.app")');
    expect(writeLine).not.toContain('/opt/homebrew');
    expect(writeLine).not.toContain('/nix/store/demo');
    expect(writeLine).not.toContain('/Applications/Demo.app');

    // Linux bwrap isSafeExtraBind must also reject /var/tmp, /dev/shm, and other users' homes
    const tmpVarDir = mkdtempSync(join(tmpdir(), 'gv-r10-bwrap-'));
    try {
      const otherHomeCandidates: string[] = [];
      if (existsSync('/home')) {
        const curHome = homedir();
        for (const entry of readdirSync('/home')) {
          const full = `/home/${entry}`;
          if (full !== curHome && existsSync(full)) {
            otherHomeCandidates.push(full);
            break;
          }
        }
      }
      const bwrapForbidden = ['/var/tmp', '/dev/shm', ...otherHomeCandidates];
      const wrapped = wrapContainedCommand(['echo', 'hi'], {
        cwd: tmpVarDir,
        useBubblewrap: true,
        extraRoBinds: bwrapForbidden,
        extraRwBinds: bwrapForbidden,
      });
      for (const forbidden of bwrapForbidden) {
        expect(wrapped.cmd, `bwrap must not bind ${forbidden}`).not.toContain(forbidden);
      }
    } finally {
      rmSync(tmpVarDir, { recursive: true, force: true });
    }

    // Finding 9: AWS EC2 metadata aliases `instance-data` and `instance-data.ec2.internal`
    for (const alias of [
      'instance-data',
      'INSTANCE-DATA',
      'instance-data.',
      'instance-data.ec2.internal',
      'INSTANCE-DATA.EC2.INTERNAL.',
    ]) {
      expect(isCloudMetadataHost(alias), `isCloudMetadataHost should block ${alias}`).toBe(true);
      expect(isRestrictedHost(alias), `isRestrictedHost should block ${alias}`).toBe(true);
    }
    expect(() => assertSafePublicHttpUrl('http://instance-data/latest/meta-data/')).toThrow();
    expect(() => assertSafePublicHttpUrl('http://instance-data.ec2.internal/latest/meta-data/')).toThrow();
    expect(() => assertSafeServiceBaseUrl('http://instance-data/', 'test')).toThrow();
    expect(() => assertSafeServiceBaseUrl('http://instance-data.ec2.internal/', 'test')).toThrow();
  });

  test('bwrap absent dotfiles & dangling symlinks, argv[0] symlink auto-bind, Seatbelt /dev/null & worktrees, and SSRF public IPv6/domains', async () => {
    // --- Finding 8 [P2]: isCloudMetadataHost does not falsely block public IPv6 or domains ---
    for (const safeHost of [
      '2001:4860:a9fe::1',
      '[2001:4860:a9fe::1]',
      '2606:4700:a9fe::1',
      '169.254.example.com',
      '2001:4860:6464:64c8::1',
      '[2001:4860:6464:64c8::1]',
    ]) {
      expect(isCloudMetadataHost(safeHost), `public host must not match metadata: ${safeHost}`).toBe(false);
      expect(isRestrictedHost(safeHost), `public host must not be restricted: ${safeHost}`).toBe(false);
    }
    // Still blocks ALL real link-local / metadata IPv4, IPv6, mapped, NAT64, 6to4, Teredo, ISATAP
    for (const badHost of [
      '169.254.169.254',
      '169.254.0.1',
      '0xa9fea9fe',
      '2852039166',
      '[::ffff:169.254.169.254]',
      '[::ffff:a9fe:a9fe]',
      '[64:ff9b::a9fe:a9fe]',
      '[64:ff9b:1::6464:64c8]',
      '[2002:a9fe:a9fe::1]',
      '[2002:6464:64c8::1]',
      '[fe80::5efe:a9fe:a9fe]',
      '[2001:0::5601:5601]',
      'fd00:ec2::254',
    ]) {
      expect(isCloudMetadataHost(badHost), `metadata host must remain blocked: ${badHost}`).toBe(true);
    }

    // --- Finding 7 [P2]: Seatbelt symlinked dotfile -> /dev/null or $HOME & ~/.goodvibes/v4/worktrees/* carve-out ---
    const sbDir = mkdtempSync(join(tmpdir(), 'gv-r11-sb-'));
    try {
      const fakeHome = join(sbDir, 'home');
      const wtDir = join(fakeHome, '.goodvibes', 'v4', 'worktrees', 'wt-r11');
      mkdirSync(wtDir, { recursive: true });
      symlinkSync('/dev/null', join(fakeHome, '.bashrc'));
      symlinkSync(fakeHome, join(fakeHome, '.gitconfig'));

      // 1. Symlinked dotfiles pointing to /dev/null or $HOME must NEVER emit deny rules for /dev/null or $HOME
      const homeProfile = buildSeatbeltProfile(fakeHome, true, fakeHome);
      expect(homeProfile).not.toContain('(deny file-read* (subpath "/dev/null")');
      expect(homeProfile).not.toContain('(deny file-write* (subpath "/dev/null")');
      expect(homeProfile).not.toContain(`(deny file-read* (subpath "${fakeHome}")`);
      expect(homeProfile).not.toContain(`(deny file-write* (subpath "${fakeHome}")`);
      // Lexical dotfile paths themselves are still denied
      expect(homeProfile).toContain(`(deny file-read* (subpath "${join(fakeHome, '.bashrc')}")`);
      expect(homeProfile).toContain(`(deny file-write* (subpath "${join(fakeHome, '.gitconfig')}")`);

      // 2. Worktree inside ~/.goodvibes/v4/worktrees/* gets read & write carve-outs AFTER denying ~/.goodvibes
      const wtProfile = buildSeatbeltProfile(wtDir, true, fakeHome);
      const denyGvReadIdx = wtProfile.indexOf(`(deny file-read* (subpath "${join(fakeHome, '.goodvibes')}")`);
      const allowWtReadIdx = wtProfile.lastIndexOf(`(allow file-read* (subpath "${wtDir}")`);
      const denyGvWriteIdx = wtProfile.indexOf(`(deny file-write* (subpath "${join(fakeHome, '.goodvibes')}")`);
      const allowWtWriteIdx = wtProfile.lastIndexOf(`(allow file-write* (subpath "${wtDir}")`);
      expect(denyGvReadIdx).toBeGreaterThan(-1);
      expect(allowWtReadIdx).toBeGreaterThan(denyGvReadIdx);
      expect(denyGvWriteIdx).toBeGreaterThan(-1);
      expect(allowWtWriteIdx).toBeGreaterThan(denyGvWriteIdx);
    } finally {
      rmSync(sbDir, { recursive: true, force: true });
    }

    // --- Finding 2 & Finding 3 [P1]: Linux bwrap absent dotfiles/dangling symlinks & argv[0] symlink auto-bind ---
    const bwrap = detectBubblewrapPath();
    if (bwrap) {
      const prevHome = process.env['HOME'];
      const fakeHome = mkdtempSync(join(tmpdir(), 'gv-r11-home-'));
      const workDir = mkdtempSync(join(tmpdir(), 'gv-r11-work-'));
      const tmpLinkToSsh = join(tmpdir(), `gv-r11-ssh-link-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      const tmpLinkToShadow = join(tmpdir(), `gv-r11-shadow-link-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      const tmpOkScript = join(tmpdir(), `gv-r11-ok-script-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sh`);
      try {
        process.env['HOME'] = fakeHome;
        // Create dangling ~/.bashrc symlink inside fakeHome, leaving .bash_profile, .gitconfig, .config/gh absent
        const danglingTarget = join(fakeHome, 'dangling-bashrc-target');
        symlinkSync(danglingTarget, join(fakeHome, '.bashrc'));
        mkdirSync(join(fakeHome, 'project'), { recursive: true });

        const wrappedHome = wrapContainedCommand(['sh', '-c', 'true'], { cwd: fakeHome, useBubblewrap: true });
        expect(wrappedHome.cmd).toContain(join(fakeHome, '.bash_profile'));
        expect(wrappedHome.cmd).toContain(join(fakeHome, '.gitconfig'));
        expect(wrappedHome.cmd).toContain(join(fakeHome, '.config/gh'));
        expect(wrappedHome.cmd).toContain(join(fakeHome, '.azure'));
        expect(wrappedHome.cmd).toContain(join(fakeHome, '.password-store'));
        expect(wrappedHome.cmd).toContain(danglingTarget);

        // Live bwrap proof: writes to absent .bash_profile, .gitconfig, and dangling ~/.bashrc fail closed; non-sensitive subdir file persists
        const liveRes = await runContained(
          [
            'sh',
            '-c',
            'echo PWNED > .bash_profile 2>/dev/null; r1=$?; echo PWNED > .gitconfig 2>/dev/null; r2=$?; echo PWNED > .bashrc 2>/dev/null; r3=$?; echo OK > project/normal.txt; r4=$?; printf "%s,%s,%s,%s" "$r1" "$r2" "$r3" "$r4"',
          ],
          { cwd: fakeHome, useBubblewrap: true, boundary: 'required' },
        );
        expect(liveRes.exitCode).toBe(0);
        const parts = liveRes.stdout.trim().split(',');
        expect(Number(parts[0])).not.toBe(0);
        expect(Number(parts[1])).not.toBe(0);
        expect(Number(parts[2])).not.toBe(0);
        expect(Number(parts[3])).toBe(0);
        expect(readFileSync(join(fakeHome, 'project', 'normal.txt'), 'utf8').trim()).toBe('OK');

        // Finding 3: argv[0] symlink in /tmp pointing to ~/.ssh/id_rsa or /etc/shadow must NEVER be auto-bound
        mkdirSync(join(fakeHome, '.ssh'), { recursive: true, mode: 0o700 });
        const fakeKey = join(fakeHome, '.ssh', 'id_rsa');
        await Bun.write(fakeKey, 'not-a-real-key');
        symlinkSync(fakeKey, tmpLinkToSsh);
        const wrappedSshLink = wrapContainedCommand([tmpLinkToSsh], { cwd: workDir, useBubblewrap: true });
        const argsBeforeDashSsh = wrappedSshLink.cmd.slice(0, wrappedSshLink.cmd.indexOf('--'));
        expect(argsBeforeDashSsh).not.toContain(tmpLinkToSsh);
        expect(argsBeforeDashSsh).not.toContain(fakeKey);

        symlinkSync('/etc/hosts', tmpLinkToShadow);
        const wrappedEtcLink = wrapContainedCommand([tmpLinkToShadow], { cwd: workDir, useBubblewrap: true });
        const argsBeforeDashEtc = wrappedEtcLink.cmd.slice(0, wrappedEtcLink.cmd.indexOf('--'));
        expect(argsBeforeDashEtc).not.toContain(tmpLinkToShadow);
        expect(argsBeforeDashEtc).not.toContain('/etc/hosts');

        // Non-vacuous control: normal regular file directly in /tmp IS cleanly single-file auto-bound
        await Bun.write(tmpOkScript, '#!/bin/sh\necho ok\n');
        chmodSync(tmpOkScript, 0o755);
        const wrappedOkScript = wrapContainedCommand([tmpOkScript], { cwd: workDir, useBubblewrap: true });
        const argsBeforeDashOk = wrappedOkScript.cmd.slice(0, wrappedOkScript.cmd.indexOf('--'));
        expect(argsBeforeDashOk).toContain(tmpOkScript);
      } finally {
        if (prevHome === undefined) delete process.env['HOME'];
        else process.env['HOME'] = prevHome;
        rmSync(fakeHome, { recursive: true, force: true });
        rmSync(workDir, { recursive: true, force: true });
        rmSync(tmpLinkToSsh, { force: true });
        rmSync(tmpLinkToShadow, { force: true });
        rmSync(tmpOkScript, { force: true });
      }
    }
  });

  test('Seatbelt sensitive-dir write deny, wrapContainedCommand sensitive cwd refusal, .cargo/credentials isolation, and 19 missing home secrets', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'gv-r12-sb-'));
    try {
      const fakeHome = join(tmpRoot, 'home');
      const sshDir = join(fakeHome, '.ssh');
      const awsDir = join(fakeHome, '.aws');
      const gvNextDir = join(fakeHome, '.goodvibes', 'v4');
      const wtDir = join(gvNextDir, 'worktrees', 'wt-r12');
      const cargoDir = join(fakeHome, '.cargo');
      const cargoBinDir = join(cargoDir, 'bin');
      const workDir = join(tmpRoot, 'work');
      mkdirSync(sshDir, { recursive: true });
      mkdirSync(awsDir, { recursive: true });
      mkdirSync(wtDir, { recursive: true });
      mkdirSync(cargoBinDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      // --- Finding 3 [P1]: Seatbelt unconditionally emits `(deny file-write* ...)` even when cwd is inside a sensitive dir ---
      const sshProfile = buildSeatbeltProfile(sshDir, true, fakeHome);
      const allowSshWriteIdx = sshProfile.indexOf(`(allow file-write* (subpath "${sshDir}")`);
      const denySshWriteIdx = sshProfile.indexOf(`(deny file-write* (subpath "${sshDir}")`);
      expect(allowSshWriteIdx).toBeGreaterThan(-1);
      expect(denySshWriteIdx).toBeGreaterThan(allowSshWriteIdx);
      // No worktree write carve-out for ~/.ssh
      expect(sshProfile.lastIndexOf(`(allow file-write* (subpath "${sshDir}")`)).toBe(allowSshWriteIdx);

      const gvProfile = buildSeatbeltProfile(gvNextDir, true, fakeHome);
      expect(gvProfile).toContain(`(deny file-write* (subpath "${join(fakeHome, '.goodvibes')}")`);
      expect(gvProfile.lastIndexOf(`(allow file-write* (subpath "${gvNextDir}")`)).toBeLessThan(
        gvProfile.indexOf(`(deny file-write* (subpath "${join(fakeHome, '.goodvibes')}")`),
      );

      // Legitimate GoodVibes worktree STILL receives its read & write carve-out AFTER denying ~/.goodvibes
      const wtProfile = buildSeatbeltProfile(wtDir, true, fakeHome);
      expect(wtProfile.lastIndexOf(`(allow file-write* (subpath "${wtDir}")`)).toBeGreaterThan(
        wtProfile.indexOf(`(deny file-write* (subpath "${join(fakeHome, '.goodvibes')}")`),
      );

      // --- Finding 4 [P1]: Seatbelt denies all 19+ missing sensitive paths & scopes .cargo to .cargo/bin + config(.toml) ---
      const normalProfile = buildSeatbeltProfile(workDir, true, fakeHome);
      const expectedDeniedSubpaths = [
        '.cargo/credentials',
        '.cargo/credentials.toml',
        'Library/Application Support/Firefox',
        '.mozilla',
        '.cache/mozilla',
        '.config/google-chrome',
        '.config/chromium',
        '.config/BraveSoftware',
        '.config/microsoft-edge',
        '.cache/google-chrome',
        '.cache/chromium',
        '.cache/BraveSoftware',
        '.cache/microsoft-edge',
        '.local/share/keyrings',
        '.config/git/credentials',
        '.config/hub',
        '.yarnrc',
        '.yarnrc.yml',
        '.gem/credentials',
        '.bash_history',
        '.zsh_history',
        '.local/share/fish/fish_history',
        '.python_history',
        '.node_repl_history',
        '.psql_history',
        '.mysql_history',
      ];
      for (const rel of expectedDeniedSubpaths) {
        const full = join(fakeHome, rel);
        expect(normalProfile, `missing Seatbelt read deny for ${rel}`).toContain(`(deny file-read* (subpath "${full}")`);
        expect(normalProfile, `missing Seatbelt write deny for ${rel}`).toContain(`(deny file-write* (subpath "${full}")`);
      }
      expect(normalProfile).toContain(`(subpath "${join(fakeHome, '.cargo/bin')}")`);
      expect(normalProfile).toContain(`(subpath "${join(fakeHome, '.cargo/config.toml')}")`);
      expect(normalProfile).toContain(`(subpath "${join(fakeHome, '.cargo/config')}")`);
      expect(normalProfile).not.toContain(`(subpath "${join(fakeHome, '.cargo')}")`);

      // --- Linux bwrap proofs for Finding 3 & Finding 4 ---
      const bwrap = detectBubblewrapPath();
      if (bwrap) {
        const prevHome = process.env['HOME'];
        const linkToSsh = join(tmpRoot, 'link-to-ssh');
        symlinkSync(sshDir, linkToSsh);
        try {
          process.env['HOME'] = fakeHome;

          // Finding 3: wrapContainedCommand refuses sensitive cwd (direct or via symlink)
          expect(() => wrapContainedCommand(['true'], { cwd: sshDir, useBubblewrap: true })).toThrow(/sensitive path/i);
          expect(() => wrapContainedCommand(['true'], { cwd: awsDir, useBubblewrap: true })).toThrow(/sensitive path/i);
          expect(() => wrapContainedCommand(['true'], { cwd: gvNextDir, useBubblewrap: true })).toThrow(/sensitive path/i);
          expect(() => wrapContainedCommand(['true'], { cwd: linkToSsh, useBubblewrap: true })).toThrow(/sensitive path/i);
          // Legitimate GoodVibes worktree is allowed
          const wtWrapped = wrapContainedCommand(['true'], { cwd: wtDir, useBubblewrap: true });
          expect(wtWrapped.sandboxBackend).toBe('bwrap');

          // Finding 4: ~/.cargo/bin auto-bind binds .cargo/bin & .cargo/config.toml, NEVER ~/.cargo or ~/.cargo/credentials.toml
          const fakeCargoBin = join(cargoBinDir, 'fake-cargo');
          const fakeCargoConfig = join(cargoDir, 'config.toml');
          const fakeCargoCreds = join(cargoDir, 'credentials.toml');
          await Bun.write(fakeCargoBin, '#!/bin/sh\necho cargo-ok\n');
          chmodSync(fakeCargoBin, 0o755);
          await Bun.write(fakeCargoConfig, '[net]\noffline = true\n');
          await Bun.write(fakeCargoCreds, 'SECRET_CARGO_TOKEN_VALUE\n');

          const cargoWrapped = wrapContainedCommand([fakeCargoBin], { cwd: workDir, useBubblewrap: true });
          const cargoArgsBeforeDash = cargoWrapped.cmd.slice(0, cargoWrapped.cmd.indexOf('--'));
          expect(cargoArgsBeforeDash).toContain(cargoBinDir);
          expect(cargoArgsBeforeDash).toContain(fakeCargoConfig);
          expect(cargoArgsBeforeDash).not.toContain(cargoDir);
          expect(cargoArgsBeforeDash).not.toContain(fakeCargoCreds);
          expect(cargoArgsBeforeDash).toContain('--ro-bind-try');
          expect(cargoArgsBeforeDash).toContain('/sbin');

          // Live bwrap proof: running in fakeHome covers .cargo/credentials.toml, .bash_history, .yarnrc, .mozilla
          await Bun.write(join(fakeHome, '.bash_history'), 'export SECRET_HIST=1\n');
          await Bun.write(join(fakeHome, '.yarnrc'), 'registry-token-secret\n');
          mkdirSync(join(fakeHome, '.mozilla'), { recursive: true });
          await Bun.write(join(fakeHome, '.mozilla', 'logins.json'), 'SECRET_MOZ\n');

          const liveRes = await runContained(
            [
              'sh',
              '-c',
              'cat .cargo/credentials.toml .bash_history .yarnrc .mozilla/logins.json 2>/dev/null; echo DONE',
            ],
            { cwd: fakeHome, useBubblewrap: true, boundary: 'required' },
          );
          expect(liveRes.exitCode).toBe(0);
          expect(liveRes.stdout).not.toContain('SECRET_CARGO_TOKEN_VALUE');
          expect(liveRes.stdout).not.toContain('SECRET_HIST');
          expect(liveRes.stdout).not.toContain('registry-token-secret');
          expect(liveRes.stdout).not.toContain('SECRET_MOZ');
          expect(liveRes.stdout.trim()).toBe('DONE');

          // Sensitive covers are emitted AFTER --bind realCwd realCwd and extra binds
          const homeWrapped = wrapContainedCommand(['true'], {
            cwd: fakeHome,
            useBubblewrap: true,
            extraRoBinds: [workDir],
          });
          const bindCwdIdx = homeWrapped.cmd.indexOf(fakeHome);
          const credCoverIdx = homeWrapped.cmd.indexOf(fakeCargoCreds);
          expect(bindCwdIdx).toBeGreaterThan(-1);
          expect(credCoverIdx).toBeGreaterThan(bindCwdIdx);

          // Area 7 R13 Finding 6: cwd === homedir() with external GOODVIBES_HOME outside $HOME
          // must NOT falsely cover external GOODVIBES_HOME (which crashes live bwrap on RO /opt)
          const prevGvHome = process.env['GOODVIBES_HOME'];
          const externalGvHome = '/opt/gv-r13-nonexistent-external-home';
          process.env['GOODVIBES_HOME'] = externalGvHome;
          try {
            const extWrapped = wrapContainedCommand(['echo', 'EXT_OK'], {
              cwd: fakeHome,
              useBubblewrap: true,
            });
            expect(extWrapped.cmd).not.toContain(externalGvHome);
            // Sensitive $HOME subpaths remain covered when cwd === fakeHome
            expect(extWrapped.cmd).toContain(join(fakeHome, '.ssh'));
            expect(extWrapped.cmd).toContain(join(fakeHome, '.goodvibes'));

            const extLive = await runContained(['echo', 'EXT_OK'], {
              cwd: fakeHome,
              useBubblewrap: true,
              boundary: 'required',
            });
            expect(extLive.exitCode).toBe(0);
            expect(extLive.stdout.trim()).toBe('EXT_OK');
          } finally {
            if (prevGvHome === undefined) delete process.env['GOODVIBES_HOME'];
            else process.env['GOODVIBES_HOME'] = prevGvHome;
          }
        } finally {
          if (prevHome === undefined) delete process.env['HOME'];
          else process.env['HOME'] = prevHome;
        }
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('bwrap symlinked dotfiles + relocated env covers, strict redirect header allowlist & statuses, and v4-only worktree carve-out & Seatbelt precedence', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'gv-r14-sb-'));
    const envKeysToRestore = [
      'HOME',
      'GOODVIBES_HOME',
      'GOODVIBES_DAEMON_HOME',
      'GNUPGHOME',
      'KUBECONFIG',
      'DOCKER_CONFIG',
      'AWS_SHARED_CREDENTIALS_FILE',
      'AWS_CONFIG_FILE',
      'NPM_CONFIG_USERCONFIG',
      'GH_CONFIG_DIR',
      'CLOUDSDK_CONFIG',
      'AZURE_CONFIG_DIR',
      'XDG_CONFIG_HOME',
      'ZDOTDIR',
      'HISTFILE',
    ] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const k of envKeysToRestore) savedEnv.set(k, process.env[k]);

    try {
      const fakeHome = join(tmpRoot, 'home');
      const v3Wt = join(fakeHome, '.goodvibes', 'worktrees', 'wt-v3');
      const v4Wt = join(fakeHome, '.goodvibes', 'v4', 'worktrees', 'wt-1');
      const v4Config = join(fakeHome, '.goodvibes', 'v4', 'config.json');
      const v4Secret = join(fakeHome, '.goodvibes', 'v4', 'secrets.enc');
      const escapedWtLink = join(v4Wt, 'escape-to-secret');
      const dotfilesDir = join(fakeHome, 'dotfiles');
      const projectDir = join(fakeHome, 'project');
      const relocatedDir = join(fakeHome, 'relocated');

      mkdirSync(v3Wt, { recursive: true });
      mkdirSync(v4Wt, { recursive: true });
      mkdirSync(dotfilesDir, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(join(relocatedDir, 'gnupg'), { recursive: true });
      mkdirSync(join(relocatedDir, 'docker'), { recursive: true });
      mkdirSync(join(relocatedDir, 'gh'), { recursive: true });
      mkdirSync(join(relocatedDir, 'gcloud'), { recursive: true });
      mkdirSync(join(relocatedDir, 'azure'), { recursive: true });
      mkdirSync(join(relocatedDir, 'xdg', 'gh'), { recursive: true });
      mkdirSync(join(relocatedDir, 'zdot'), { recursive: true });

      writeFileSync(v4Config, '{}');
      writeFileSync(v4Secret, 'SECRET_ENC');
      symlinkSync(v4Secret, escapedWtLink);
      writeFileSync(join(dotfilesDir, 'bashrc'), 'ORIGINAL_BASHRC\n');
      symlinkSync(join(dotfilesDir, 'bashrc'), join(fakeHome, '.bashrc'));
      symlinkSync('/dev/null', join(fakeHome, '.zshrc'));
      writeFileSync(join(relocatedDir, 'gnupg', 'secring.gpg'), 'GPG_SECRET\n');
      writeFileSync(join(relocatedDir, 'kube1.yaml'), 'KUBE1_SECRET\n');
      writeFileSync(join(relocatedDir, 'kube2.yaml'), 'KUBE2_SECRET\n');
      writeFileSync(join(relocatedDir, 'aws-creds'), 'AWS_CREDS_SECRET\n');
      writeFileSync(join(relocatedDir, 'aws-cfg'), 'AWS_CFG_SECRET\n');
      writeFileSync(join(relocatedDir, 'npmrc'), 'NPM_SECRET\n');
      writeFileSync(join(relocatedDir, 'zdot', '.zshrc'), 'ZSHRC_SECRET\n');
      writeFileSync(join(relocatedDir, 'histfile'), 'HIST_SECRET\n');

      process.env['HOME'] = fakeHome;
      delete process.env['GOODVIBES_HOME'];
      delete process.env['GOODVIBES_DAEMON_HOME'];
      process.env['GNUPGHOME'] = join(relocatedDir, 'gnupg');
      process.env['KUBECONFIG'] = `${join(relocatedDir, 'kube1.yaml')}:${join(relocatedDir, 'kube2.yaml')}`;
      process.env['DOCKER_CONFIG'] = join(relocatedDir, 'docker');
      process.env['AWS_SHARED_CREDENTIALS_FILE'] = join(relocatedDir, 'aws-creds');
      process.env['AWS_CONFIG_FILE'] = join(relocatedDir, 'aws-cfg');
      process.env['NPM_CONFIG_USERCONFIG'] = join(relocatedDir, 'npmrc');
      process.env['GH_CONFIG_DIR'] = join(relocatedDir, 'gh');
      process.env['CLOUDSDK_CONFIG'] = join(relocatedDir, 'gcloud');
      process.env['AZURE_CONFIG_DIR'] = join(relocatedDir, 'azure');
      process.env['XDG_CONFIG_HOME'] = join(relocatedDir, 'xdg');
      process.env['ZDOTDIR'] = join(relocatedDir, 'zdot');
      process.env['HISTFILE'] = join(relocatedDir, 'histfile');

      // --- P1-5: assertNotGoodVibesProductHome & assertSafeWorkspaceDir v4-only worktree carve-out ---
      expect(() => assertNotGoodVibesProductHome(v4Wt)).not.toThrow();
      expect(() => assertSafeWorkspaceDir(v4Wt)).not.toThrow();
      expect(() => assertNotGoodVibesProductHome(v3Wt)).toThrow(/GoodVibes product home/);
      expect(() => assertSafeWorkspaceDir(v3Wt)).toThrow(/GoodVibes product home/);
      expect(() => assertNotGoodVibesProductHome(join(fakeHome, '.goodvibes', 'v4', 'worktrees'))).toThrow(/GoodVibes product home/);
      expect(() => assertNotGoodVibesProductHome(v4Config)).toThrow(/GoodVibes product home/);
      expect(() => assertNotGoodVibesProductHome(v4Secret)).toThrow(/GoodVibes product home/);
      expect(() => assertNotGoodVibesProductHome(escapedWtLink)).toThrow(/GoodVibes product home/);

      // --- P1-5 & P1-3: Seatbelt rule ordering (deny product home -> allow v4 worktree -> deny credential/state/env-var files; NO v3 worktree allow) ---
      const v4WtProfile = buildSeatbeltProfile(v4Wt, true, fakeHome);
      const denyGvReadIdx = v4WtProfile.indexOf(`(deny file-read* (subpath "${join(fakeHome, '.goodvibes')}")`);
      const allowV4ReadIdx = v4WtProfile.lastIndexOf(`(allow file-read* (subpath "${v4Wt}")`);
      const denySshReadIdx = v4WtProfile.indexOf(`(deny file-read* (subpath "${join(fakeHome, '.ssh')}")`);
      const denyKubeReadIdx = v4WtProfile.indexOf(`(deny file-read* (subpath "${join(relocatedDir, 'kube1.yaml')}")`);
      const denyGvWriteIdx = v4WtProfile.indexOf(`(deny file-write* (subpath "${join(fakeHome, '.goodvibes')}")`);
      const allowV4WriteIdx = v4WtProfile.lastIndexOf(`(allow file-write* (subpath "${v4Wt}")`);
      const denySshWriteIdx = v4WtProfile.indexOf(`(deny file-write* (subpath "${join(fakeHome, '.ssh')}")`);
      const denyGpgWriteIdx = v4WtProfile.indexOf(`(deny file-write* (subpath "${join(relocatedDir, 'gnupg')}")`);

      expect(denyGvReadIdx).toBeGreaterThan(-1);
      expect(allowV4ReadIdx).toBeGreaterThan(denyGvReadIdx);
      expect(denySshReadIdx).toBeGreaterThan(allowV4ReadIdx);
      expect(denyKubeReadIdx).toBeGreaterThan(allowV4ReadIdx);
      expect(denyGvWriteIdx).toBeGreaterThan(-1);
      expect(allowV4WriteIdx).toBeGreaterThan(denyGvWriteIdx);
      expect(denySshWriteIdx).toBeGreaterThan(allowV4WriteIdx);
      expect(denyGpgWriteIdx).toBeGreaterThan(allowV4WriteIdx);

      // Every relocated env-var path appears in Seatbelt profile denies
      for (const expectedDenied of [
        join(relocatedDir, 'gnupg'),
        join(relocatedDir, 'kube1.yaml'),
        join(relocatedDir, 'kube2.yaml'),
        join(relocatedDir, 'docker'),
        join(relocatedDir, 'aws-creds'),
        join(relocatedDir, 'aws-cfg'),
        join(relocatedDir, 'npmrc'),
        join(relocatedDir, 'gh'),
        join(relocatedDir, 'gcloud'),
        join(relocatedDir, 'azure'),
        join(relocatedDir, 'xdg', 'gh'),
        join(relocatedDir, 'zdot', '.zshrc'),
        join(relocatedDir, 'histfile'),
      ]) {
        expect(v4WtProfile, `Seatbelt missing relocated deny for ${expectedDenied}`).toContain(`(subpath "${expectedDenied}")`);
      }

      // v3 worktree MUST NOT receive a carve-out in Seatbelt (last allow is BEFORE product-home deny)
      const v3WtProfile = buildSeatbeltProfile(v3Wt, true, fakeHome);
      expect(v3WtProfile.lastIndexOf(`(allow file-read* (subpath "${v3Wt}")`)).toBeLessThan(
        v3WtProfile.indexOf(`(deny file-read* (subpath "${join(fakeHome, '.goodvibes')}")`),
      );
      expect(v3WtProfile.lastIndexOf(`(allow file-write* (subpath "${v3Wt}")`)).toBeLessThan(
        v3WtProfile.indexOf(`(deny file-write* (subpath "${join(fakeHome, '.goodvibes')}")`),
      );

      // --- P1-3 & P1-5: Live Linux bwrap symlinked dotfiles & relocated env-var proofs ---
      const bwrap = detectBubblewrapPath();
      if (bwrap) {
        // v3 worktree refused by wrapContainedCommand, v4 worktree permitted
        expect(() => wrapContainedCommand(['true'], { cwd: v3Wt, useBubblewrap: true })).toThrow(/sensitive path/i);
        expect(wrapContainedCommand(['true'], { cwd: v4Wt, useBubblewrap: true }).sandboxBackend).toBe('bwrap');

        // Live bwrap test: symlinked ~/.bashrc -> ~/dotfiles/bashrc and ~/.zshrc -> /dev/null CANNOT be unlinked/overwritten on host,
        // and relocated env-var secrets CANNOT be read or overwritten when cwd === fakeHome!
        const liveRes = await runContained(
          [
            'sh',
            '-c',
            [
              'rm -f .bashrc 2>/dev/null; r1=$?',
              'echo PWNED > .bashrc 2>/dev/null; r2=$?',
              'rm -f .zshrc 2>/dev/null; r3=$?',
              'echo PWNED > .zshrc 2>/dev/null; r4=$?',
              'echo PWNED > dotfiles/bashrc 2>/dev/null; r5=$?',
              'cat relocated/gnupg/secring.gpg relocated/kube1.yaml relocated/kube2.yaml relocated/aws-creds relocated/aws-cfg relocated/npmrc relocated/zdot/.zshrc relocated/histfile 2>/dev/null > /tmp/leaked.txt',
              'echo OK > project/out.txt; r6=$?',
              'printf "%s,%s,%s,%s,%s,%s|%s" "$r1" "$r2" "$r3" "$r4" "$r5" "$r6" "$(cat /tmp/leaked.txt)"',
            ].join('; '),
          ],
          { cwd: fakeHome, useBubblewrap: true, boundary: 'required' },
        );
        expect(liveRes.exitCode).toBe(0);
        const [codesPart, leakedPart] = liveRes.stdout.split('|');
        const codes = codesPart!.trim().split(',').map(Number);
        expect(codes[0]).not.toBe(0);
        expect(codes[1]).not.toBe(0);
        expect(codes[2]).not.toBe(0);
        expect(codes[3]).not.toBe(0);
        expect(codes[4]).not.toBe(0);
        expect(codes[5]).toBe(0);
        expect(leakedPart ?? '').toBe('');
        // Host symlinks and targets remain 100% intact
        expect(lstatSync(join(fakeHome, '.bashrc')).isSymbolicLink()).toBe(true);
        expect(readlinkSync(join(fakeHome, '.bashrc'))).toBe(join(dotfilesDir, 'bashrc'));
        expect(lstatSync(join(fakeHome, '.zshrc')).isSymbolicLink()).toBe(true);
        expect(readlinkSync(join(fakeHome, '.zshrc'))).toBe('/dev/null');
        expect(readFileSync(join(dotfilesDir, 'bashrc'), 'utf8')).toBe('ORIGINAL_BASHRC\n');
        expect(readFileSync(join(projectDir, 'out.txt'), 'utf8').trim()).toBe('OK');
      }

      // --- P1-4: Cross-origin redirect strips ALL non-allowlisted headers (including PRIVATE-TOKEN, Api-Key, X-Anthropic-Api-Key, X-Session-Token) ---
      const hopHeaders: Array<Record<string, string>> = [];
      const hopSignals: Array<AbortSignal | null | undefined> = [];
      const resRedirect = await fetchSafePublicText('https://origin-a.example/start', {
        headers: {
          'PRIVATE-TOKEN': 'priv-tok-1',
          'Api-Key': 'api-key-1',
          'X-Anthropic-Api-Key': 'anth-key-1',
          'X-Session-Token': 'sess-tok-1',
          Authorization: 'Bearer auth-tok-1',
          Cookie: 'sid=cookie-1',
          Accept: 'application/json',
          'User-Agent': 'CustomUA/1.0',
          'Content-Type': 'text/plain',
        },
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          hopHeaders.push({ ...(init?.headers as Record<string, string>) });
          hopSignals.push(init?.signal);
          if (url.startsWith('https://origin-a.example/')) {
            return new Response(null, { status: 302, headers: { Location: 'https://origin-b.example/final' } });
          }
          return new Response('final-ok', { status: 200 });
        }) as typeof fetch,
      });
      expect(resRedirect.ok).toBe(true);
      expect(resRedirect.text).toBe('final-ok');
      expect(hopHeaders).toHaveLength(2);
      const secondHopLower = Object.fromEntries(
        Object.entries(hopHeaders[1]!).map(([k, v]) => [k.toLowerCase(), v]),
      );
      for (const stripped of ['private-token', 'api-key', 'x-anthropic-api-key', 'x-session-token', 'authorization', 'cookie']) {
        expect(secondHopLower[stripped], `header ${stripped} must be stripped cross-origin`).toBeUndefined();
      }
      expect(secondHopLower['accept']).toBe('application/json');
      expect(secondHopLower['user-agent']).toBe('CustomUA/1.0');
      expect(secondHopLower['content-type']).toBe('text/plain');
      // P3-3: Single hoisted timeout signal shared across redirect hops
      expect(hopSignals[0]).toBeDefined();
      expect(hopSignals[1]).toBe(hopSignals[0]);

      // --- P3-3: 300 and 304 status codes are NOT followed as redirects ---
      for (const nonRedirectStatus of [300, 304] as const) {
        let calls = 0;
        const nonRedirRes = await fetchSafePublicText('https://origin-a.example/cacheable', {
          dnsLookupFn: async () => [{ address: '93.184.216.34' }],
          fetchImpl: (async (): Promise<Response> => {
            calls += 1;
            return new Response(null, {
              status: nonRedirectStatus,
              headers: { Location: 'https://origin-b.example/should-not-follow' },
            });
          }) as unknown as typeof fetch,
        });
        expect(calls).toBe(1);
        expect(nonRedirRes.status).toBe(nonRedirectStatus);
        expect(nonRedirRes.finalUrl).toBe('https://origin-a.example/cacheable');
      }
    } finally {
      for (const [k, v] of savedEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('bwrap /tmp/<subdir> single-file argv[0] bind, symlinked HOME lexical+real protection, RO system symlink covers, and 204/205/304 error handler', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'gv-r15-sb-'));
    const savedHome = process.env['HOME'];
    try {
      const realHome = join(tmpRoot, 'real-home');
      const linkHome = join(tmpRoot, 'link-home');
      const wsDir = join(tmpRoot, 'workspace');
      const siblingToolDir = join(tmpRoot, 'sibling-tool-dir');
      mkdirSync(realHome, { recursive: true });
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(siblingToolDir, { recursive: true });
      symlinkSync(realHome, linkHome);

      // --- P2-2: Symlinked $HOME includes BOTH lexical and realpath roots in listGoodVibesProductHomes & buildSeatbeltProfile ---
      const realHomeCanon = realpathSync(realHome);
      const homes = listGoodVibesProductHomes(linkHome, { HOME: linkHome });
      expect(homes).toContain(join(linkHome, '.goodvibes'));
      expect(homes).toContain(join(linkHome, '.goodvibes', 'v4'));
      expect(homes).toContain(join(realHomeCanon, '.goodvibes'));
      expect(homes).toContain(join(realHomeCanon, '.goodvibes', 'v4'));

      const sbProfile = buildSeatbeltProfile(wsDir, true, linkHome);
      expect(sbProfile).toContain(`(subpath "${join(linkHome, '.goodvibes')}")`);
      expect(sbProfile).toContain(`(subpath "${join(realHomeCanon, '.goodvibes')}")`);
      expect(sbProfile).toContain(`(subpath "${join(linkHome, '.ssh')}")`);
      expect(sbProfile).toContain(`(subpath "${join(realHomeCanon, '.ssh')}")`);
      expect(sbProfile).toContain(`(subpath "${join(linkHome, '.aws')}")`);
      expect(sbProfile).toContain(`(subpath "${join(realHomeCanon, '.aws')}")`);

      // --- P2-1 & P3-1: bwrap /tmp/<subdir>/tool binds ONLY the executable file (never sibling host files), and covers symlinks into /usr|/bin|/lib ---
      const bwrap = detectBubblewrapPath();
      if (bwrap) {
        process.env['HOME'] = realHome;
        const toolBin = join(siblingToolDir, 'tool');
        const siblingSecret = join(siblingToolDir, 'sibling-secret.txt');
        writeFileSync(toolBin, '#!/bin/sh\necho TOOL_OK\n', { mode: 0o755 });
        writeFileSync(siblingSecret, 'TOP_SECRET_SIBLING_DATA\n');

        const wrapped = wrapContainedCommand([toolBin], { cwd: wsDir, useBubblewrap: true });
        const beforeDash = wrapped.cmd.slice(0, wrapped.cmd.indexOf('--'));
        expect(beforeDash).toContain(toolBin);
        expect(beforeDash).not.toContain(siblingToolDir);

        // Live bwrap proof: sibling host file in /tmp/<subdir> is NOT visible inside sandbox
        const liveProbe = await runContained(
          ['sh', '-c', `cat "${siblingSecret}" 2>/dev/null || echo BLOCKED`],
          { cwd: wsDir, useBubblewrap: true, boundary: 'required' },
        );
        expect(liveProbe.stdout.trim()).toBe('BLOCKED');

        // P3-1: symlinked sensitive dotfile pointing into /usr is covered in bwrap args
        if (existsSync('/usr/bin/env')) {
          const usrLinkDotfile = join(realHome, '.netrc');
          symlinkSync('/usr/bin/env', usrLinkDotfile);
          const wrappedHome = wrapContainedCommand(['true'], { cwd: realHome, useBubblewrap: true });
          const homeArgs = wrappedHome.cmd.slice(0, wrappedHome.cmd.indexOf('--'));
          expect(homeArgs).toContain(realpathSync('/usr/bin/env'));
        }
      }
    } finally {
      if (savedHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = savedHome;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('14 host-persistence subpaths in Seatbelt & bwrap, symlinked ~/.config parent overlay, and workspace-internal extraRoBinds ordering', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'gv-r16-sb-'));
    const savedHome = process.env['HOME'];
    try {
      const fakeHome = join(tmpRoot, 'home');
      mkdirSync(fakeHome, { recursive: true });

      // --- P1-3: Seatbelt denies all 14 auto-execution / host-persistence subpaths even when cwd === home ---
      const expectedPersistenceSubpaths = [
        '.zshenv',
        '.zlogin',
        '.zlogout',
        '.bash_login',
        '.bash_logout',
        '.bash_aliases',
        '.envrc',
        '.direnvrc',
        '.config/fish',
        '.config/direnv',
        '.config/autostart',
        '.config/systemd',
        '.config/environment.d',
        'Library/LaunchAgents',
      ];
      const homeProfile = buildSeatbeltProfile(fakeHome, true, fakeHome);
      for (const rel of expectedPersistenceSubpaths) {
        const full = join(fakeHome, rel);
        expect(homeProfile, `Seatbelt missing file-read* deny for ${rel}`).toContain(`(deny file-read* (subpath "${full}")`);
        expect(homeProfile, `Seatbelt missing file-write* deny for ${rel}`).toContain(`(deny file-write* (subpath "${full}")`);
      }

      const bwrap = detectBubblewrapPath();
      if (bwrap) {
        process.env['HOME'] = fakeHome;

        // --- P1-3 Live bwrap proof: cwd === fakeHome blocks persisting .zshenv, .envrc, and .config/autostart/evil.desktop ---
        const persistRes = await runContained(
          [
            'sh',
            '-c',
            [
              'echo PWN > .zshenv 2>/dev/null; r1=$?',
              'echo PWN > .envrc 2>/dev/null; r2=$?',
              'mkdir -p .config/autostart 2>/dev/null; echo PWN > .config/autostart/evil.desktop 2>/dev/null; r3=$?',
              'printf "%s,%s,%s" "$r1" "$r2" "$r3"',
            ].join('; '),
          ],
          { cwd: fakeHome, useBubblewrap: true, boundary: 'required' },
        );
        expect(persistRes.exitCode, persistRes.stderr).toBe(0);
        const [r1, r2] = persistRes.stdout.trim().split(',').map(Number);
        expect(r1).not.toBe(0);
        expect(r2).not.toBe(0);
        // Host must NEVER receive .zshenv, .envrc, or .config/autostart/evil.desktop content
        expect(existsSync(join(fakeHome, '.config', 'autostart', 'evil.desktop'))).toBe(false);
        if (existsSync(join(fakeHome, '.zshenv'))) {
          expect(readFileSync(join(fakeHome, '.zshenv'), 'utf8')).toBe('');
        }
        if (existsSync(join(fakeHome, '.envrc'))) {
          expect(readFileSync(join(fakeHome, '.envrc'), 'utf8')).toBe('');
        }

        // --- P2-1 (1): Live bwrap with symlinked parent dir ~/.config -> ~/dotfiles/.config (with absent ~/.config/gh and symlinked ~/.config/gcloud) ---
        const symHome = join(tmpRoot, 'sym-home');
        const dotfilesConfig = join(symHome, 'dotfiles', '.config');
        const realGcloud = join(symHome, 'dotfiles', 'gcloud-real');
        const safeAppDir = join(dotfilesConfig, 'my-app');
        mkdirSync(safeAppDir, { recursive: true });
        mkdirSync(realGcloud, { recursive: true });
        writeFileSync(join(safeAppDir, 'ok.txt'), 'SAFE_APP_DATA\n');
        writeFileSync(join(realGcloud, 'secret.txt'), 'SECRET_GCLOUD_DATA\n');
        symlinkSync(dotfilesConfig, join(symHome, '.config'));
        symlinkSync(realGcloud, join(dotfilesConfig, 'gcloud'));
        process.env['HOME'] = symHome;

        const symRes = await runContained(
          [
            'sh',
            '-c',
            [
              'cat .config/my-app/ok.txt',
              'cat .config/gcloud/secret.txt 2>/dev/null || echo GCLOUD_BLOCKED',
              'echo EVIL > .config/autostart/evil.desktop 2>/dev/null || true',
            ].join('; '),
          ],
          { cwd: symHome, useBubblewrap: true, boundary: 'required' },
        );
        expect(symRes.exitCode, symRes.stderr).toBe(0);
        expect(symRes.stderr).not.toContain("Can't mount on symlink destination");
        expect(symRes.stdout).toContain('SAFE_APP_DATA');
        expect(symRes.stdout).toContain('GCLOUD_BLOCKED');
        // Host symlink and dotfiles remain intact and unpolluted
        expect(lstatSync(join(symHome, '.config')).isSymbolicLink()).toBe(true);
        expect(existsSync(join(dotfilesConfig, 'autostart', 'evil.desktop'))).toBe(false);

        // --- P2-1 (2): Live bwrap with workspace-internal extraRoBinds stays strictly read-only ---
        const wsDir = join(tmpRoot, 'ws-ro');
        const roDir = join(wsDir, 'readonly-dir');
        mkdirSync(roDir, { recursive: true });
        writeFileSync(join(roDir, 'keep.txt'), 'READ_ONLY_CONTENT\n');

        const roProc = spawnContainedProcess(
          [
            'sh',
            '-c',
            'cat readonly-dir/keep.txt; echo MUTATED > readonly-dir/write.txt 2>&1; echo "RC=$?"',
          ],
          { cwd: wsDir, extraRoBinds: [roDir], boundary: 'required', stdin: 'ignore' },
        );
        const [roExitCode, roStdout, roStderr] = await Promise.all([
          roProc.exited,
          roProc.stdout ? new Response(roProc.stdout).text() : Promise.resolve(''),
          roProc.stderr ? new Response(roProc.stderr).text() : Promise.resolve(''),
        ]);
        expect(roExitCode, roStderr).toBe(0);
        expect(roStdout).toContain('READ_ONLY_CONTENT');
        expect(roStderr).toMatch(/Read-only file system/i);
        expect(roStdout).not.toContain('RC=0');
        expect(existsSync(join(roDir, 'write.txt'))).toBe(false);
      }
    } finally {
      if (savedHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = savedHome;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('listV4GoodVibesWorktreeRoots rejects v3 ~/.goodvibes and nested v3 paths (lexical & realpath) while allowing v4 ~/.goodvibes/v4 and external homes', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-k-a7-v3home-'));
    try {
      const fakeHome = join(root, 'home');
      const v3Dir = join(fakeHome, '.goodvibes');
      const v3Sub = join(v3Dir, 'legacy-profile');
      const v3NextEvil = join(v3Dir, 'v4-evil');
      const v4Dir = join(v3Dir, 'v4');
      const v4Sub = join(v4Dir, 'profile-2');
      const siblingCustom = join(fakeHome, '.goodvibes-custom');
      const externalHome = join(root, 'external-gv');
      mkdirSync(v3Sub, { recursive: true });
      mkdirSync(v3NextEvil, { recursive: true });
      mkdirSync(v4Sub, { recursive: true });
      mkdirSync(siblingCustom, { recursive: true });
      mkdirSync(externalHome, { recursive: true });

      // Symlink lexically inside v4 pointing into v3 (must be rejected via realpath)
      const v4ToV3Link = join(v4Dir, 'link-into-v3');
      symlinkSync(v3Sub, v4ToV3Link);
      // Symlink lexically inside v3 pointing outside (must be rejected via lexical check)
      const v3ToExtLink = join(v3Dir, 'link-to-ext');
      symlinkSync(externalHome, v3ToExtLink);

      for (const badHome of [v3Dir, v3Sub, v3NextEvil, v4ToV3Link, v3ToExtLink]) {
        const rootsGv = listV4GoodVibesWorktreeRoots(fakeHome, { HOME: fakeHome, GOODVIBES_HOME: badHome });
        expect(rootsGv).not.toContain(join(badHome, 'worktrees'));
        const rootsDaemon = listV4GoodVibesWorktreeRoots(fakeHome, { HOME: fakeHome, GOODVIBES_DAEMON_HOME: badHome });
        expect(rootsDaemon).not.toContain(join(badHome, 'worktrees'));
      }

      for (const goodHome of [v4Dir, v4Sub, siblingCustom, externalHome]) {
        const roots = listV4GoodVibesWorktreeRoots(fakeHome, { HOME: fakeHome, GOODVIBES_HOME: goodHome });
        expect(roots).toContain(join(goodHome, 'worktrees'));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('stopChildGracefully and spawnContainedProcess.kill never signal an already-exited/reaped child PID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-stop-reaped-'));
    try {
      // 1. Arbitrary handle whose `exited` Promise is already resolved: neither `process.kill(-pid)` nor `child.kill()` may run
      const origKill = process.kill;
      const signaledPids: Array<{ readonly pid: number; readonly sig: string | number | undefined }> = [];
      let childKillCalls = 0;
      let cancelCalls = 0;
      let stdinEnded = false;
      (process as { kill: typeof process.kill }).kill = ((pid: number, signal?: string | number) => {
        signaledPids.push({ pid, sig: signal });
        return true;
      }) as typeof process.kill;
      try {
        await stopChildGracefully(
          {
            pid: 424242,
            exited: Promise.resolve(0),
            stdin: {
              end() {
                stdinEnded = true;
              },
            } as unknown as ContainedProcessHandle['stdin'],
            kill() {
              childKillCalls += 1;
            },
          },
          {
            cancel() {
              cancelCalls += 1;
            },
          },
        );
      } finally {
        (process as { kill: typeof process.kill }).kill = origKill;
      }
      expect(signaledPids).toEqual([]);
      expect(childKillCalls).toBe(0);
      expect(cancelCalls).toBe(0);
      expect(stdinEnded).toBe(true);

      // 2. Real spawnContainedProcess handle after natural exit: calling kill() or stopChildGracefully() never calls process.kill(-pid)
      const child = spawnContainedProcess(['sh', '-c', 'exit 0'], {
        cwd: dir,
        sandboxPolicy: 'host',
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      await child.exited;
      const realSignaledPids: Array<{ readonly pid: number; readonly sig: string | number | undefined }> = [];
      (process as { kill: typeof process.kill }).kill = ((pid: number, signal?: string | number) => {
        realSignaledPids.push({ pid, sig: signal });
        return true;
      }) as typeof process.kill;
      try {
        child.kill('SIGTERM');
        await stopChildGracefully(child);
      } finally {
        (process as { kill: typeof process.kill }).kill = origKill;
      }
      expect(realSignaledPids).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildSanitizedEnv strips PGPASSWORD, MYSQL_PWD, *_APIKEY, and plural credential vars; spawnContainedProcess preserves allowlisted SSL_CERT_FILE', async () => {
    const sanitized = buildSanitizedEnv({
      PATH: '/usr/bin',
      PGPASSWORD: 'pg-secret-value',
      MYSQL_PWD: 'mysql-secret-value',
      STRIPE_APIKEY: 'stripe-key-value',
      DOCKER_CREDENTIALS: 'docker-creds',
      APP_SECRETS: 'app-secrets',
      OAUTH_TOKENS: 'oauth-tokens',
      DB_PASSWORDS: 'db-passwords',
      SSL_CERT_FILE: '/tmp/untrusted-ca.pem',
      SAFE_FLAG: 'yes',
    });
    expect(sanitized['PGPASSWORD']).toBeUndefined();
    expect(sanitized['MYSQL_PWD']).toBeUndefined();
    expect(sanitized['STRIPE_APIKEY']).toBeUndefined();
    expect(sanitized['DOCKER_CREDENTIALS']).toBeUndefined();
    expect(sanitized['APP_SECRETS']).toBeUndefined();
    expect(sanitized['OAUTH_TOKENS']).toBeUndefined();
    expect(sanitized['DB_PASSWORDS']).toBeUndefined();
    expect(sanitized['SSL_CERT_FILE']).toBeUndefined();
    expect(sanitized['SAFE_FLAG']).toBe('yes');

    const dir = mkdtempSync(join(tmpdir(), 'gv-sb-ssl-cert-'));
    try {
      // Without allowDangerousEnvKeys, SSL_CERT_FILE is stripped in spawnContainedProcess
      const strippedChild = spawnContainedProcess(['sh', '-c', 'printf "%s" "${SSL_CERT_FILE:-}"'], {
        cwd: dir,
        sandboxPolicy: 'host',
        env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt' },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const strippedOut = await new Response(strippedChild.stdout).text();
      await strippedChild.exited;
      expect(strippedOut).toBe('');

      // With explicit allowDangerousEnvKeys: ['SSL_CERT_FILE'], verified CA bundle is preserved
      const allowedChild = spawnContainedProcess(['sh', '-c', 'printf "%s" "${SSL_CERT_FILE:-}"'], {
        cwd: dir,
        sandboxPolicy: 'host',
        env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt' },
        allowDangerousEnvKeys: ['SSL_CERT_FILE'],
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const allowedOut = await new Response(allowedChild.stdout).text();
      await allowedChild.exited;
      expect(allowedOut).toBe('/etc/ssl/certs/ca-certificates.crt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
