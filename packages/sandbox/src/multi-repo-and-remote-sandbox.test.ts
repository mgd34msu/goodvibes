import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertWithinAnyWorkspace,
  buildSanitizedEnv,
  buildSeatbeltProfile,
  matchesForbiddenSystemPath,
  stripDynamicLinkerEnv,
  wrapContainedCommand,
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

  test('extraRwBinds and extraRoBinds are honored across bwrap/seatbelt builders and filter forbidden paths', () => {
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
  });

  test('Windows UNC administrative/hidden shares and loopback UNC servers are rejected by matchesForbiddenSystemPath', () => {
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
    }

    // Legitimate remote non-admin UNC workspace shares stay allowed
    expect(matchesForbiddenSystemPath('//server/share/subdir', true)).toBe(false);
    expect(matchesForbiddenSystemPath('\\\\fileserver\\projects\\app', true)).toBe(false);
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
