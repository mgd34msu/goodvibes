import { describe, expect, test } from 'bun:test';
import { HookChainEngine } from './index.ts';

describe('mod-hooks', () => {
  test('evaluates ordered pre-tool hooks with warn and deny verdicts', async () => {
    const eng = new HookChainEngine();
    eng.register({ name: 'audit-log', stage: 'pre-tool', toolPattern: '*', action: 'warn', message: 'logged', priority: 10 });
    eng.register({ name: 'block-exec', stage: 'pre-tool', toolPattern: 'exec', action: 'deny', message: 'frozen window', priority: 20 });

    const okRes = await eng.dispatchAsync('pre-tool', 'read');
    expect(okRes.allowed).toBe(true);
    expect(okRes.warnings).toEqual(['audit-log: logged']);

    const denied = await eng.dispatchAsync('pre-tool', 'exec');
    expect(denied.allowed).toBe(false);
    expect(denied.deniedBy).toBe('block-exec');
  });
});
