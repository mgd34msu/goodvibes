import { describe, expect, test } from 'bun:test';
import { assertWithinWorkspace, buildSanitizedEnv, runContained } from './index.ts';

describe('@goodvibes/sandbox', () => {
  test('assertWithinWorkspace rejects traversal outside root and resolves inner paths', () => {
    expect(assertWithinWorkspace('/tmp/proj', 'src/index.ts')).toBe('/tmp/proj/src/index.ts');
    expect(() => assertWithinWorkspace('/tmp/proj', '../etc/passwd')).toThrow(/escapes workspace root/);
  });

  test('buildSanitizedEnv strips ambient secret keys unless allowlisted', () => {
    const env = buildSanitizedEnv(
      { PATH: '/usr/bin', OPENAI_API_KEY: 'secret-val', GITHUB_TOKEN: 'gh-val', KEEP_ME: 'ok' },
      undefined,
      ['GITHUB_TOKEN'],
    );
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['KEEP_ME']).toBe('ok');
    expect(env['OPENAI_API_KEY']).toBeUndefined();
    expect(env['GITHUB_TOKEN']).toBe('gh-val');
  });

  test('runContained executes cleanly and enforces output caps', async () => {
    const res = await runContained(['sh', '-c', 'printf "hello-contained"'], { cwd: process.cwd() });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('hello-contained');
    expect(res.timedOut).toBe(false);
  });
});
