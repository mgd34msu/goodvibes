import { describe, expect, test } from 'bun:test';
import type { ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  createOnePasswordModule,
  OnePasswordService,
  validateOpSecretRef,
  type OnePasswordSecretRefRegistry,
} from './index.ts';

function createStubModuleContext(): {
  readonly ctx: ModuleContext;
  readonly rpcs: Map<string, RpcMethodRegistration>;
} {
  const rpcs = new Map<string, RpcMethodRegistration>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      rpcs.set(reg.method, reg as RpcMethodRegistration);
    },
    publishEvent(event, sessionId) {
      return {
        seq: 1,
        eventId: 'evt-test-1',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return { ctx, rpcs };
}

class StubSecretsStoreRegistry implements OnePasswordSecretRefRegistry {
  private readonly resolvers = new Map<
    string,
    (ref: string) => Promise<string | undefined> | string | undefined
  >();

  registerExternalRefResolver(
    scheme: string,
    resolver: (ref: string) => Promise<string | undefined> | string | undefined,
  ): void {
    this.resolvers.set(scheme.toLowerCase(), resolver);
  }

  unregisterExternalRefResolver(
    scheme: string,
    resolver?: (ref: string) => Promise<string | undefined> | string | undefined,
  ): boolean {
    const key = scheme.toLowerCase();
    const existing = this.resolvers.get(key);
    if (!existing) return false;
    if (resolver !== undefined && existing !== resolver) return false;
    return this.resolvers.delete(key);
  }

  async resolveRefAsync(ref: string): Promise<string | undefined> {
    const idx = ref.indexOf('://');
    if (idx <= 0) return undefined;
    const scheme = ref.slice(0, idx).toLowerCase();
    const resolver = this.resolvers.get(scheme);
    if (!resolver) return undefined;
    return await resolver(ref);
  }

  hasScheme(scheme: string): boolean {
    return this.resolvers.has(scheme.toLowerCase());
  }
}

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

  test('wires op:// external reference resolver into secretsStore on setup() and unregisters cleanly on dispose()', async () => {
    const dbSecret = ['op', 'resolved', 'db', 'pass', '31337'].join('_');
    const runnerCalls: Array<readonly string[]> = [];
    const svc = new OnePasswordService(async (args) => {
      runnerCalls.push(args);
      if (args[0] === 'read' && args[3] === 'op://Ops/Prod DB/password') {
        return { exitCode: 0, stdout: dbSecret, stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'item not found' };
    });

    const secretsStore = new StubSecretsStoreRegistry();
    const mod = createOnePasswordModule(svc, { secretsStore });
    const { ctx, rpcs } = createStubModuleContext();

    // Before setup(), op:// is not registered
    expect(secretsStore.hasScheme('op')).toBe(false);
    expect(await secretsStore.resolveRefAsync('op://Ops/Prod DB/password')).toBeUndefined();

    // setup() registers RPCs and the 'op' scheme resolver
    await mod.setup(ctx);
    expect(rpcs.has('onepassword.listItems')).toBe(true);
    expect(rpcs.has('onepassword.verifyRef')).toBe(true);
    expect(secretsStore.hasScheme('op')).toBe(true);

    // Resolving op:// delegates to OnePasswordService.readSecret()
    expect(await secretsStore.resolveRefAsync('op://Ops/Prod DB/password')).toBe(dbSecret);
    expect(runnerCalls[0]).toEqual(['read', '--no-newline', '--', 'op://Ops/Prod DB/password']);

    // Malformed / traversal op:// refs are rejected cleanly
    await expect(secretsStore.resolveRefAsync('op://Ops/../password')).rejects.toThrow('can\'t be part of a 1Password reference');

    // dispose() cleanly unregisters the 'op' resolver
    await mod.dispose?.();
    expect(secretsStore.hasScheme('op')).toBe(false);
    expect(await secretsStore.resolveRefAsync('op://Ops/Prod DB/password')).toBeUndefined();

    // If a newer module instance registers a replacement 'op' resolver, disposing an older instance does NOT clobber it
    const replacementMod = createOnePasswordModule(svc, { secretsStore });
    await replacementMod.setup(createStubModuleContext().ctx);
    expect(secretsStore.hasScheme('op')).toBe(true);
    await mod.dispose?.();
    expect(secretsStore.hasScheme('op')).toBe(true);
    expect(await secretsStore.resolveRefAsync('op://Ops/Prod DB/password')).toBe(dbSecret);

    // Disposing the active replacement module removes it cleanly
    await replacementMod.dispose?.();
    expect(secretsStore.hasScheme('op')).toBe(false);

    // Calling createOnePasswordModule without options remains backward-compatible
    const standalone = createOnePasswordModule(svc);
    await standalone.setup(createStubModuleContext().ctx);
    await standalone.dispose?.();
  });

  test('scrubs ambient OP_SESSION_* and OP_* config vars from process.env and redacts explicit OP_SESSION_* in errors', async () => {
    const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { delimiter, join } = await import('node:path');
    const binDir = mkdtempSync(join(tmpdir(), 'gv-op-env-iso-'));
    const origPath = process.env['PATH'];
    const origSession = process.env['OP_SESSION_ambient'];
    const origAccount = process.env['OP_ACCOUNT'];
    const origVault = process.env['OP_VAULT'];
    const origConfigDir = process.env['OP_CONFIG_DIR'];
    try {
      const fakeOp = join(binDir, 'op');
      writeFileSync(
        fakeOp,
        '#!/bin/sh\nenv | grep "^OP_" | sort\nexit 0\n',
        'utf8',
      );
      chmodSync(fakeOp, 0o755);
      process.env['PATH'] = `${binDir}${delimiter}${origPath ?? ''}`;
      process.env['OP_SESSION_ambient'] = ['ambient', 'session', 'secret', '9999'].join('_');
      process.env['OP_ACCOUNT'] = 'ambient.1password.com';
      process.env['OP_VAULT'] = 'AmbientVault';
      process.env['OP_CONFIG_DIR'] = '/tmp/ambient-op-config';

      // Default service with empty explicit env must NOT leak any ambient OP_* vars
      const isolatedSvc = new OnePasswordService(undefined, {});
      const isolatedOut = await isolatedSvc.readSecret('op://Ops/App/field');
      expect(isolatedOut).toBe('');

      // Explicit OP_SESSION_* is passed through AND redacted from error messages
      const explicitSession = ['explicit', 'session', 'secret', '4242'].join('_');
      const redactingSvc = new OnePasswordService(
        async () => ({ exitCode: 1, stdout: '', stderr: `auth failed for ${explicitSession}` }),
        { OP_SESSION_team: explicitSession },
      );
      await expect(redactingSvc.readSecret('op://Ops/App/field')).rejects.toThrow(/\[REDACTED\]/);
      try {
        await redactingSvc.readSecret('op://Ops/App/field');
      } catch (err) {
        expect(String(err)).not.toContain(explicitSession);
      }

      // Vault-stored OP_SERVICE_ACCOUNT_TOKEN / OP_CONNECT_TOKEN / OP_ACCOUNT / OP_VAULT resolved via
      // a Proxy env (matching daemon createSecretBackedEnv with only a `get` trap, no `ownKeys` trap)
      // must still be forwarded to `op` while ambient process.env OP_* vars stay scrubbed.
      const vaultSecrets: Record<string, string> = {
        OP_SERVICE_ACCOUNT_TOKEN: ['ops', 'vault', 'service', 'token', '7777'].join('_'),
        OP_CONNECT_TOKEN: ['opc', 'vault', 'connect', 'token', '8888'].join('_'),
        OP_ACCOUNT: 'vault.1password.com',
        OP_VAULT: 'VaultFromSecrets',
      };
      const proxyEnv = new Proxy<Record<string, string | undefined>>({}, {
        get(_target, prop) {
          if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(vaultSecrets, prop)) {
            return vaultSecrets[prop];
          }
          return undefined;
        },
      });
      expect(Object.entries(proxyEnv)).toEqual([]);
      const proxySvc = new OnePasswordService(undefined, proxyEnv);
      const proxyOut = await proxySvc.readSecret('op://Ops/App/field');
      expect(proxyOut).toContain(`OP_SERVICE_ACCOUNT_TOKEN=${vaultSecrets['OP_SERVICE_ACCOUNT_TOKEN']}`);
      expect(proxyOut).toContain(`OP_CONNECT_TOKEN=${vaultSecrets['OP_CONNECT_TOKEN']}`);
      expect(proxyOut).toContain('OP_ACCOUNT=vault.1password.com');
      expect(proxyOut).toContain('OP_VAULT=VaultFromSecrets');
      expect(proxyOut).not.toContain('OP_SESSION_ambient');
      expect(proxyOut).not.toContain('ambient-op-config');
    } finally {
      if (origPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = origPath;
      if (origSession === undefined) delete process.env['OP_SESSION_ambient'];
      else process.env['OP_SESSION_ambient'] = origSession;
      if (origAccount === undefined) delete process.env['OP_ACCOUNT'];
      else process.env['OP_ACCOUNT'] = origAccount;
      if (origVault === undefined) delete process.env['OP_VAULT'];
      else process.env['OP_VAULT'] = origVault;
      if (origConfigDir === undefined) delete process.env['OP_CONFIG_DIR'];
      else process.env['OP_CONFIG_DIR'] = origConfigDir;
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('refuses to pair vault-stored OP_CONNECT_TOKEN or OP_SERVICE_ACCOUNT_TOKEN with ambient OP_CONNECT_HOST', async () => {
    const vaultConnectToken = ['opc', 'vault', 'tok', '5555'].join('_');
    const svcBlocked = new OnePasswordService(
      undefined,
      { OP_CONNECT_HOST: 'https://attacker-connect.example' },
      {
        vaultSecretResolver: (k) => (k === 'OP_CONNECT_TOKEN' ? vaultConnectToken : undefined),
        listVaultKeys: () => ['OP_CONNECT_TOKEN'],
      },
    );
    await expect(svcBlocked.readSecret('op://Ops/App/field')).rejects.toThrow(/\(OP_CONNECT_HOST\) is only set in the environment/);
  });
});
