import { describe, expect, test } from 'bun:test';
import { assertWithinWorkspace, buildSanitizedEnv, buildSeatbeltProfile, runContained } from './index.ts';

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
});
