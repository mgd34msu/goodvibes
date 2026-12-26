import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import type { VariableChange } from '@goodvibes/contracts/programs';
import { EventSink } from '@goodvibes/kernel';
import { EncryptedSecretsStore } from '@goodvibes/secrets';
import { runDaemonMigrations } from './daemon-migrations.ts';
import { ProgramAccounts } from './program-accounts.ts';
import { noteWhatKeysAreFor } from './save-with-keys.ts';

test('a secret of a program goes only to the address and the program it was entered for', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-program-accounts-'));
  const sink = new EventSink(join(dir, 'goodvibes.db'));
  try {
    runDaemonMigrations(sink);
    const secrets = new EncryptedSecretsStore(dir, { keyStorage: 'file' });
    const program = { driverId: 'claude-code' } as const;
    const accounts = new ProgramAccounts({
      sink,
      secrets,
      programs: () => [program.driverId],
      agents: () => [],
      running: () => 0,
      changed: () => {},
      setAnew: () => {},
      stop: async () => {},
    });
    const change = (...variables: readonly VariableChange[]) => accounts.change(program, { variables });
    const address = (value: string | null): VariableChange => ({ name: 'ANTHROPIC_BASE_URL', value, isSecret: false });
    const token = (value: string): VariableChange => ({ name: 'ANTHROPIC_AUTH_TOKEN', value, isSecret: true });
    const given = async (): Promise<string | undefined> => (await accounts.start(program))?.variables['ANTHROPIC_AUTH_TOKEN'];
    const refused = '"ANTHROPIC_AUTH_TOKEN" was saved for another address or program. Enter it again.';

    await change(address('https://first.example'), token('one'));
    await change(address('https://first.example/v1'));
    expect(await given()).toBe('one');

    await change(address('https://second.example'));
    await accounts.change(program, { name: 'Another name' });
    await expect(given()).rejects.toThrow(refused);
    await change(address(null));
    await expect(given()).rejects.toThrow(refused);
    await change(address('https://second.example'), token('two'));
    expect(await given()).toBe('two');
    await accounts.change(program, { fields: { path: join(dir, 'another-program') } });
    await expect(given()).rejects.toThrow(refused);

    // Saved by a version that did not note it: it is for the address there is at the first start.
    await accounts.change(program, { fields: { path: null } });
    const key = 'drivers.account.claude-code.default.variable.ANTHROPIC_AUTH_TOKEN';
    expect(secrets.get(key)).toBe('two');
    secrets.set(key, 'two');
    expect(secrets.savedFor(key)).toBeUndefined();
    noteWhatKeysAreFor(secrets, accounts.secretPlaces());
    expect(await given()).toBe('two');
    await change(address('https://third.example'));
    await expect(given()).rejects.toThrow(refused);
  } finally {
    sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
