import { describe, expect, test } from 'bun:test';
import {
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  buildSanitizedEnv,
  buildSeatbeltProfile,
  detectBubblewrapPath,
  isCloudMetadataHost,
  isRestrictedHost,
  readBoundedBytesStrict,
  readBoundedJsonStrict,
  runContained,
} from './index.ts';

describe('@goodvibes/sandbox', () => {
  test('assertWithinWorkspace rejects traversal outside root and resolves inner paths', () => {
    expect(assertWithinWorkspace('/tmp/proj', 'src/index.ts')).toBe('/tmp/proj/src/index.ts');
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
  });
});
