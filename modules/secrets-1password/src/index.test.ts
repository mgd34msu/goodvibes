import { describe, expect, test } from 'bun:test';
import { OnePasswordService, validateOpSecretRef } from './index.ts';

describe('secrets-1password', () => {
  test('validates op:// refs strictly, lists metadata, and verifies refs without leaking plaintext', async () => {
    const secretValue = ['super', 'secret', 'op', 'val', '99999'].join('-');
    const svc = new OnePasswordService(async (args) => {
      if (args[0] === 'item') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ id: 'item1', title: 'Prod DB', vault: { name: 'Ops' }, category: 'DATABASE' }]),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: secretValue, stderr: '' };
    });

    expect(() => validateOpSecretRef('http://not-op')).toThrow();
    expect(() => validateOpSecretRef('op://vault/../field')).toThrow();
    expect(() => validateOpSecretRef('op://-vault/item/field')).toThrow();

    const items = await svc.listItems('Ops');
    expect(items[0]?.title).toBe('Prod DB');

    const verified = await svc.verifyRef('op://Ops/Prod DB/password');
    expect(verified.present).toBe(true);
    expect(verified.length).toBe(secretValue.length);
    expect(JSON.stringify(verified)).not.toContain(secretValue);
  });
});
