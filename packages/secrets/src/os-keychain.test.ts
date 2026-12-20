import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AsyncLinuxSecretServiceBackend,
  AsyncMacOsKeychainBackend,
  AsyncWindowsDpapiKeychainBackend,
  computeMasterKeyFingerprint,
  createPlatformOsKeychainBackend,
  DEFAULT_DPAPI_BLOB_FILENAME,
  DEFAULT_LINUX_KEYCHAIN_APPLICATION,
  DEFAULT_LINUX_KEYCHAIN_KIND,
  DEFAULT_MACOS_KEYCHAIN_ACCOUNT,
  DEFAULT_MACOS_KEYCHAIN_SERVICE,
  deriveVaultKeychainSlotId,
  EncryptedSecretsStore,
  isHeadlessOrIsolatedEnv,
  LinuxSecretServiceBackend,
  MacOsKeychainBackend,
  MemoryAsyncKeychainBackend,
  MemoryKeychainBackend,
  OsKeychainError,
  SecretStoreUnreadableError,
  WindowsDpapiKeychainBackend,
  type KeychainCommandOptions,
  type KeychainCommandResult,
} from './index.ts';

describe('@goodvibes/secrets OS keychain master-key wrapping', () => {
  test('stores new master key in OS keychain, writes non-secret secrets.key.meta only, and reloads cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-kc-'));
    try {
      const keychain = new MemoryKeychainBackend({ name: 'macos-keychain' });
      const store = new EncryptedSecretsStore(dir, { keychain });
      const statusBefore = store.masterKeyStorageStatus();
      expect(statusBefore).toEqual({ storage: 'keychain', backend: 'macos-keychain', hardened: true });

      const secretVal = ['kc', 'roundtrip', 'token', '5511'].join('_');
      store.set('OPENAI_API_KEY', secretVal);

      // Plaintext secrets.key must NEVER exist on disk when keychain succeeded
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(true);
      expect(keychain.hasKey()).toBe(true);

      const metaRaw = readFileSync(join(dir, 'secrets.key.meta'), 'utf8');
      const keyHex = keychain.getRawHex()!;
      expect(metaRaw).not.toContain(keyHex);
      const meta = JSON.parse(metaRaw) as { version: number; storage: string; backend: string; fingerprint: string };
      expect(meta.version).toBe(1);
      expect(meta.storage).toBe('keychain');
      expect(meta.backend).toBe('macos-keychain');
      expect(meta.fingerprint).toBe(computeMasterKeyFingerprint(Buffer.from(keyHex, 'hex')));

      // Reopen in a fresh EncryptedSecretsStore instance backed by the same keychain
      const reopened = new EncryptedSecretsStore(dir, { keychain });
      expect(reopened.masterKeyStorageStatus()).toEqual({ storage: 'keychain', backend: 'macos-keychain', hardened: true });
      expect(reopened.get('OPENAI_API_KEY')).toBe(secretVal);

      // Subsequent write succeeds and verifies keychain consistency
      const secondVal = ['kc', 'second', 'secret', '6622'].join('_');
      reopened.set('ANTHROPIC_API_KEY', secondVal);
      expect(store.get('ANTHROPIC_API_KEY')).toBe(secondVal);

      store.dispose();
      reopened.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('transparently migrates plaintext secrets.key into keychain after readback verification and securely removes secrets.key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-migrate-'));
    try {
      // Phase 1: Create vault in file fallback mode (headless / no keychain)
      const val1 = ['mig', 'secret', 'alpha', '1001'].join('_');
      const val2 = ['mig', 'secret', 'beta', '2002'].join('_');
      const fileStore = new EncryptedSecretsStore(dir, { keyStorage: 'file' });
      fileStore.set('OPENAI_API_KEY', val1);
      expect(fileStore.masterKeyStorageStatus()).toEqual({ storage: 'file', hardened: false });
      expect(existsSync(join(dir, 'secrets.key'))).toBe(true);
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(false);
      const originalKeyHex = readFileSync(join(dir, 'secrets.key'), 'utf8').trim();
      fileStore.dispose();

      // Phase 2: Reopen with an available OS keychain -> transparent migration!
      const keychain = new MemoryKeychainBackend({ name: 'linux-secret-service' });
      const migratedStore = new EncryptedSecretsStore(dir, { keychain });
      expect(migratedStore.masterKeyStorageStatus()).toEqual({
        storage: 'keychain',
        backend: 'linux-secret-service',
        hardened: true,
      });
      expect(migratedStore.get('OPENAI_API_KEY')).toBe(val1);

      // Plaintext secrets.key must be wiped & unlinked; keychain must hold exact original key; meta records migration
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(true);
      expect(keychain.getRawHex()).toBe(originalKeyHex);
      expect(keychain.getStats().sets).toBe(1);
      expect(keychain.getStats().gets).toBeGreaterThanOrEqual(1);

      const meta = JSON.parse(readFileSync(join(dir, 'secrets.key.meta'), 'utf8')) as { migratedAt?: number; fingerprint: string };
      expect(typeof meta.migratedAt).toBe('number');
      expect(meta.fingerprint).toBe(computeMasterKeyFingerprint(Buffer.from(originalKeyHex, 'hex')));

      // Writes after migration stay in keychain without recreating plaintext secrets.key
      migratedStore.set('ANTHROPIC_API_KEY', val2);
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);

      const reopened = new EncryptedSecretsStore(dir, { keychain });
      expect(reopened.get('OPENAI_API_KEY')).toBe(val1);
      expect(reopened.get('ANTHROPIC_API_KEY')).toBe(val2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('preserves plaintext secrets.key with zero data loss when keychain write, readback, or unlock fails in auto mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-safe-fallback-'));
    try {
      const val = ['safe', 'fallback', 'val', '3030'].join('_');
      const initial = new EncryptedSecretsStore(dir, { keyStorage: 'file' });
      initial.set('OPENAI_API_KEY', val);
      const origKeyHex = readFileSync(join(dir, 'secrets.key'), 'utf8').trim();

      // 1. Corrupt readback during migration -> MUST NOT delete secrets.key!
      const corruptKc = new MemoryKeychainBackend({ name: 'test-kc', corruptReadback: true });
      const s1 = new EncryptedSecretsStore(dir, { keychain: corruptKc });
      expect(s1.get('OPENAI_API_KEY')).toBe(val);
      expect(s1.masterKeyStorageStatus()).toEqual({ storage: 'file', hardened: false });
      expect(existsSync(join(dir, 'secrets.key'))).toBe(true);
      expect(readFileSync(join(dir, 'secrets.key'), 'utf8').trim()).toBe(origKeyHex);
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(false);

      // 2. Keychain write error -> MUST NOT delete secrets.key!
      const failKc = new MemoryKeychainBackend({ name: 'test-kc', failOnSet: true });
      const s2 = new EncryptedSecretsStore(dir, { keychain: failKc });
      expect(s2.get('OPENAI_API_KEY')).toBe(val);
      expect(s2.masterKeyStorageStatus()).toEqual({ storage: 'file', hardened: false });
      expect(existsSync(join(dir, 'secrets.key'))).toBe(true);

      // 3. Keychain locked -> falls back cleanly in auto mode; throws in strict keyStorage="keychain" mode
      const lockedKc = new MemoryKeychainBackend({ name: 'test-kc', locked: true });
      const s3 = new EncryptedSecretsStore(dir, { keychain: lockedKc });
      expect(s3.get('OPENAI_API_KEY')).toBe(val);
      expect(s3.masterKeyStorageStatus()).toEqual({ storage: 'file', hardened: false });
      expect(() => new EncryptedSecretsStore(dir, { keychain: lockedKc, keyStorage: 'keychain' })).toThrow(SecretStoreUnreadableError);
      expect(existsSync(join(dir, 'secrets.key'))).toBe(true);

      // 4. Keychain unavailable -> falls back cleanly in auto mode
      const unavailKc = new MemoryKeychainBackend({ name: 'test-kc', available: false });
      const s4 = new EncryptedSecretsStore(dir, { keychain: unavailKc });
      expect(s4.get('OPENAI_API_KEY')).toBe(val);
      expect(s4.masterKeyStorageStatus()).toEqual({ storage: 'file', hardened: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses to mint a new key or clobber keychain-backed vault when keychain is locked, missing, or swapped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-kc-guard-'));
    try {
      const keychain = new MemoryKeychainBackend({ name: 'macos-keychain' });
      const val = ['guard', 'secret', 'val', '4040'].join('_');
      const store = new EncryptedSecretsStore(dir, { keychain });
      store.set('OPENAI_API_KEY', val);
      const origHex = keychain.getRawHex()!;
      const encSnapshot = readFileSync(join(dir, 'secrets.enc'), 'utf8');

      // 1. Keychain becomes unavailable
      keychain.setAvailable(false);
      expect(() => new EncryptedSecretsStore(dir, { keychain })).toThrow(SecretStoreUnreadableError);
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);

      // 2. Keychain becomes locked
      keychain.setAvailable(true);
      keychain.setLocked(true);
      expect(() => new EncryptedSecretsStore(dir, { keychain })).toThrow(SecretStoreUnreadableError);

      // 3. Keychain entry missing
      keychain.setLocked(false);
      keychain.clear();
      expect(() => new EncryptedSecretsStore(dir, { keychain })).toThrow(SecretStoreUnreadableError);

      // 4. Keychain entry swapped to a different key -> fingerprint mismatch detected on both read AND write
      const swappedHex = origHex.startsWith('0') ? `1${origHex.slice(1)}` : `0${origHex.slice(1)}`;
      keychain.setRawHex(swappedHex);
      expect(() => new EncryptedSecretsStore(dir, { keychain })).toThrow(SecretStoreUnreadableError);
      expect(() => store.set('ANTHROPIC_API_KEY', 'should_not_write')).toThrow(SecretStoreUnreadableError);
      expect(readFileSync(join(dir, 'secrets.enc'), 'utf8')).toBe(encSnapshot);

      // 5. Restoring original key recovers cleanly
      keychain.setRawHex(origHex);
      expect(new EncryptedSecretsStore(dir, { keychain }).get('OPENAI_API_KEY')).toBe(val);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('supports async OS keychain hydration and transparent migration via EncryptedSecretsStore.open()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-async-kc-'));
    try {
      const secretA = ['async', 'kc', 'alpha', '7007'].join('_');
      const secretB = ['async', 'kc', 'beta', '8008'].join('_');

      // Start with plaintext secrets.key
      const fileStore = new EncryptedSecretsStore(dir, { keyStorage: 'file' });
      fileStore.set('OPENAI_API_KEY', secretA);
      expect(existsSync(join(dir, 'secrets.key'))).toBe(true);
      fileStore.dispose();

      // Open with async keychain -> migrates plaintext key and wipes secrets.key
      const asyncKc = new MemoryAsyncKeychainBackend({ name: 'linux-secret-service' });
      const opened = await EncryptedSecretsStore.open(dir, { asyncKeychain: asyncKc });
      expect(opened.masterKeyStorageStatus()).toEqual({
        storage: 'keychain',
        backend: 'linux-secret-service',
        hardened: true,
      });
      expect(opened.get('OPENAI_API_KEY')).toBe(secretA);
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(true);

      // Synchronous writes work cleanly after async open
      opened.set('ANTHROPIC_API_KEY', secretB);

      // Fresh async open reads both secrets cleanly
      const reopened = await EncryptedSecretsStore.open(dir, { asyncKeychain: asyncKc });
      expect(reopened.get('OPENAI_API_KEY')).toBe(secretA);
      expect(reopened.get('ANTHROPIC_API_KEY')).toBe(secretB);

      // Unavailable async keychain falls back cleanly to file storage on brand-new vault in auto mode
      const dir2 = mkdtempSync(join(tmpdir(), 'gv-secrets-async-fallback-'));
      try {
        const unavailAsync = new MemoryAsyncKeychainBackend({ name: 'linux-secret-service', available: false });
        const fallbackStore = await EncryptedSecretsStore.open(dir2, { asyncKeychain: unavailAsync });
        expect(fallbackStore.masterKeyStorageStatus()).toEqual({ storage: 'file', hardened: false });
        fallbackStore.set('OPENAI_API_KEY', secretA);
        expect(existsSync(join(dir2, 'secrets.key'))).toBe(true);
      } finally {
        rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('MacOsKeychainBackend invokes security CLI with stdin (never exposing key in argv) and classifies locked/not-found', async () => {
    let stored: string | null = null;
    const calls: Array<{ readonly argv: readonly string[]; readonly stdin?: string | undefined }> = [];

    const runner = (argv: readonly string[], opts?: KeychainCommandOptions): KeychainCommandResult => {
      calls.push({ argv, ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}) });
      if (argv[0] === 'security' && argv[1] === '-i') {
        const match = /^add-generic-password -U -s (\S+) -a (\S+) -w ([0-9a-f]{64})\n$/i.exec(opts?.stdin ?? '');
        if (!match) return { exitCode: 1, stdout: '', stderr: 'security: SecKeychainItemCreateFromContent invalid' };
        expect(match[1]).toBe(DEFAULT_MACOS_KEYCHAIN_SERVICE);
        expect(match[2]).toBe(DEFAULT_MACOS_KEYCHAIN_ACCOUNT);
        stored = match[3]!;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'security' && argv[1] === 'find-generic-password') {
        if (!stored) return { exitCode: 44, stdout: '', stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' };
        return { exitCode: 0, stdout: `${stored}\n`, stderr: '' };
      }
      if (argv[0] === 'security' && argv[1] === 'delete-generic-password') {
        if (!stored) return { exitCode: 44, stdout: '', stderr: 'The specified item could not be found' };
        stored = null;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
    };

    const backend = new MacOsKeychainBackend({
      runner,
      platform: 'darwin',
      env: {},
    });
    expect(backend.isAvailable()).toBe(true);
    expect(backend.getMasterKey()).toBeNull();

    const key = Buffer.alloc(32, 0xab);
    backend.setMasterKey(key);
    // Ensure key hex never appears in process argv!
    for (const c of calls) {
      expect(c.argv.join(' ')).not.toContain(key.toString('hex'));
    }
    const loaded = backend.getMasterKey();
    expect(loaded?.equals(key)).toBe(true);
    expect(backend.deleteMasterKey()).toBe(true);
    expect(backend.deleteMasterKey()).toBe(false);

    // Async macOS variant
    const asyncBackend = new AsyncMacOsKeychainBackend({
      runner: async (argv, opts) => runner(argv, opts),
      platform: 'darwin',
      env: {},
    });
    await asyncBackend.setMasterKey(key);
    expect((await asyncBackend.getMasterKey())?.equals(key)).toBe(true);

    // Locked keychain classification
    const lockedBackend = new MacOsKeychainBackend({
      runner: () => ({ exitCode: 36, stdout: '', stderr: 'User interaction is not allowed.' }),
      platform: 'darwin',
      env: {},
    });
    let caught: unknown;
    try {
      lockedBackend.getMasterKey();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OsKeychainError);
    expect((caught as OsKeychainError).code).toBe('locked');
  });

  test('LinuxSecretServiceBackend uses secret-tool with stdin, checks DBUS_SESSION_BUS_ADDRESS, and classifies unavailable/locked', async () => {
    let stored: string | null = null;
    const calls: Array<{ readonly argv: readonly string[]; readonly stdin?: string | undefined }> = [];

    const runner = (argv: readonly string[], opts?: KeychainCommandOptions): KeychainCommandResult => {
      calls.push({ argv, ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}) });
      if (argv[0] === 'secret-tool' && argv[1] === 'store') {
        expect(argv).toContain(DEFAULT_LINUX_KEYCHAIN_APPLICATION);
        expect(argv).toContain(DEFAULT_LINUX_KEYCHAIN_KIND);
        stored = (opts?.stdin ?? '').trim();
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'secret-tool' && argv[1] === 'lookup') {
        if (!stored) return { exitCode: 1, stdout: '', stderr: '' };
        return { exitCode: 0, stdout: `${stored}\n`, stderr: '' };
      }
      if (argv[0] === 'secret-tool' && argv[1] === 'clear') {
        const had = stored !== null;
        stored = null;
        return { exitCode: had ? 0 : 1, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    };

    // Headless Linux (no DBUS_SESSION_BUS_ADDRESS) -> unavailable
    const headless = new LinuxSecretServiceBackend({ runner, platform: 'linux', env: {} });
    expect(headless.isAvailable()).toBe(false);

    // Desktop Linux with D-Bus session bus -> available
    const desktopEnv = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
    const backend = new LinuxSecretServiceBackend({ runner, platform: 'linux', env: desktopEnv });
    expect(backend.isAvailable()).toBe(true);
    expect(backend.getMasterKey()).toBeNull();

    const key = Buffer.alloc(32, 0xcd);
    backend.setMasterKey(key);
    for (const c of calls) {
      expect(c.argv.join(' ')).not.toContain(key.toString('hex'));
    }
    expect(backend.getMasterKey()?.equals(key)).toBe(true);
    expect(backend.deleteMasterKey()).toBe(true);
    expect(backend.deleteMasterKey()).toBe(false);

    // Async Linux variant
    const asyncBackend = new AsyncLinuxSecretServiceBackend({
      runner: async (argv, opts) => runner(argv, opts),
      platform: 'linux',
      env: desktopEnv,
    });
    await asyncBackend.setMasterKey(key);
    expect((await asyncBackend.getMasterKey())?.equals(key)).toBe(true);

    // Missing D-Bus service error classification
    const dbusDown = new LinuxSecretServiceBackend({
      runner: () => ({ exitCode: 1, stdout: '', stderr: 'Cannot autolaunch D-Bus without X11 $DISPLAY' }),
      platform: 'linux',
      env: desktopEnv,
    });
    let caught: unknown;
    try {
      dbusDown.getMasterKey();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OsKeychainError);
    expect((caught as OsKeychainError).code).toBe('unavailable');
  });

  test('WindowsDpapiKeychainBackend wraps master key with PowerShell CurrentUser DPAPI via stdin and stores only encrypted blob', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-dpapi-'));
    try {
      const calls: Array<{ readonly argv: readonly string[]; readonly stdin?: string | undefined }> = [];
      const runner = (argv: readonly string[], opts?: KeychainCommandOptions): KeychainCommandResult => {
        calls.push({ argv, ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}) });
        const script = argv[argv.length - 1] ?? '';
        if (script.includes('ProtectedData]::Protect')) {
          expect(script).toContain('CurrentUser');
          const wrapped = Buffer.from(`DPAPI:${opts?.stdin ?? ''}`, 'utf8').toString('base64');
          return { exitCode: 0, stdout: wrapped, stderr: '' };
        }
        if (script.includes('ProtectedData]::Unprotect')) {
          expect(script).toContain('CurrentUser');
          const decoded = Buffer.from((opts?.stdin ?? '').trim(), 'base64').toString('utf8');
          if (!decoded.startsWith('DPAPI:')) return { exitCode: 1, stdout: '', stderr: 'CryptographicException: bad blob' };
          return { exitCode: 0, stdout: decoded.slice('DPAPI:'.length), stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      };

      const backend = new WindowsDpapiKeychainBackend({
        runner,
        dataDir: dir,
        platform: 'win32',
        env: {},
      });
      expect(backend.isAvailable()).toBe(true);
      expect(backend.getMasterKey()).toBeNull();

      const key = Buffer.alloc(32, 0xef);
      backend.setMasterKey(key);
      for (const c of calls) {
        expect(c.argv.join(' ')).not.toContain(key.toString('hex'));
      }
      const blobPath = join(dir, DEFAULT_DPAPI_BLOB_FILENAME);
      expect(existsSync(blobPath)).toBe(true);
      // On-disk blob is DPAPI-wrapped base64, never raw hex
      expect(readFileSync(blobPath, 'utf8')).not.toContain(key.toString('hex'));

      expect(backend.getMasterKey()?.equals(key)).toBe(true);
      expect(backend.deleteMasterKey()).toBe(true);
      expect(existsSync(blobPath)).toBe(false);

      // Async Windows DPAPI variant
      const asyncBackend = new AsyncWindowsDpapiKeychainBackend({
        runner: async (argv, opts) => runner(argv, opts),
        dataDir: dir,
        platform: 'win32',
        env: {},
      });
      await asyncBackend.setMasterKey(key);
      expect((await asyncBackend.getMasterKey())?.equals(key)).toBe(true);
      expect(await asyncBackend.deleteMasterKey()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detects headless/CI/isolated environments and builds platform backends via factory', () => {
    expect(isHeadlessOrIsolatedEnv('darwin', { GOODVIBES_TEST_ISOLATED: '1' })).toBe(true);
    expect(isHeadlessOrIsolatedEnv('darwin', { CI: 'true' })).toBe(true);
    expect(isHeadlessOrIsolatedEnv('darwin', {})).toBe(false);
    expect(isHeadlessOrIsolatedEnv('linux', {})).toBe(true);
    expect(isHeadlessOrIsolatedEnv('linux', { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' })).toBe(false);
    expect(isHeadlessOrIsolatedEnv('win32', {})).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-factory-'));
    try {
      const noopRunner = (): KeychainCommandResult => ({ exitCode: 1, stdout: '', stderr: '' });
      expect(createPlatformOsKeychainBackend({ dataDir: dir })).toBeNull();
      expect(createPlatformOsKeychainBackend({ dataDir: dir, runner: noopRunner, platform: 'darwin', env: {} })?.name).toBe('macos-keychain');
      expect(createPlatformOsKeychainBackend({ dataDir: dir, runner: noopRunner, platform: 'linux', env: {} })?.name).toBe('linux-secret-service');
      expect(createPlatformOsKeychainBackend({ dataDir: dir, runner: noopRunner, platform: 'win32', env: {} })?.name).toBe('windows-dpapi');

      // Corrupt secrets.key.meta is rejected cleanly
      writeFileSync(join(dir, 'secrets.key.meta'), JSON.stringify({ version: 99 }), 'utf8');
      expect(() => new EncryptedSecretsStore(dir)).toThrow(SecretStoreUnreadableError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('EncryptedSecretsStore.open(dataDir, { keychainRunner }) handles headless/CI fallback and interactive macOS/Linux/Windows desktops cleanly', async () => {
    // 1. Headless / CI environment gracefully falls back to 0600 file storage without failing startup
    const headlessDir = mkdtempSync(join(tmpdir(), 'gv-secrets-open-headless-'));
    try {
      let runnerCalls = 0;
      const store = await EncryptedSecretsStore.open(headlessDir, {
        platform: 'linux',
        env: { CI: 'true' },
        keychainRunner: async () => {
          runnerCalls += 1;
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      });
      expect(runnerCalls).toBe(0);
      expect(store.masterKeyStorageStatus()).toEqual({ storage: 'file', hardened: false });
      const val = ['headless', 'fallback', 'val', '1122'].join('_');
      store.set('OPENAI_API_KEY', val);
      expect(existsSync(join(headlessDir, 'secrets.key'))).toBe(true);
      expect(existsSync(join(headlessDir, 'secrets.key.meta'))).toBe(false);
      expect(store.get('OPENAI_API_KEY')).toBe(val);
      store.dispose();
    } finally {
      rmSync(headlessDir, { recursive: true, force: true });
    }

    // 2. Interactive Linux desktop with missing secret-tool (exit 127) falls back gracefully to file storage
    const missingCliDir = mkdtempSync(join(tmpdir(), 'gv-secrets-open-nocli-'));
    try {
      const store = await EncryptedSecretsStore.open(missingCliDir, {
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        keychainRunner: async () => ({ exitCode: 127, stdout: '', stderr: 'ENOENT: secret-tool not found' }),
      });
      expect(store.masterKeyStorageStatus()).toEqual({ storage: 'file', hardened: false });
      const val = ['nocli', 'fallback', 'val', '3344'].join('_');
      store.set('OPENAI_API_KEY', val);
      expect(store.get('OPENAI_API_KEY')).toBe(val);
      store.dispose();
    } finally {
      rmSync(missingCliDir, { recursive: true, force: true });
    }

    // 3. Interactive macOS desktop: migrates existing plaintext secrets.key into keychain via stdin and wipes secrets.key
    const macDir = mkdtempSync(join(tmpdir(), 'gv-secrets-open-mac-'));
    try {
      const preStore = new EncryptedSecretsStore(macDir, { keyStorage: 'file' });
      const val = ['mac', 'migrated', 'secret', '5566'].join('_');
      preStore.set('OPENAI_API_KEY', val);
      const originalKeyHex = readFileSync(join(macDir, 'secrets.key'), 'utf8').trim();
      preStore.dispose();

      let storedHex = '';
      const capturedCalls: Array<{ readonly argv: readonly string[]; readonly stdin?: string | undefined }> = [];
      const macRunner = async (argv: readonly string[], opts?: KeychainCommandOptions): Promise<KeychainCommandResult> => {
        capturedCalls.push({ argv, stdin: opts?.stdin });
        if (argv[0] === 'security' && argv[1] === '-i') {
          const m = /-w\s+([0-9a-f]{64})/i.exec(opts?.stdin ?? '');
          if (m?.[1]) storedHex = m[1];
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'security' && argv[1] === 'find-generic-password') {
          return storedHex
            ? { exitCode: 0, stdout: `${storedHex}\n`, stderr: '' }
            : { exitCode: 44, stdout: '', stderr: 'could not be found' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      };

      const opened = await EncryptedSecretsStore.open(macDir, {
        platform: 'darwin',
        env: {},
        keychainRunner: macRunner,
      });
      expect(opened.masterKeyStorageStatus()).toEqual({
        storage: 'keychain',
        backend: 'macos-keychain',
        hardened: true,
      });
      expect(opened.get('OPENAI_API_KEY')).toBe(val);
      expect(existsSync(join(macDir, 'secrets.key'))).toBe(false);
      expect(existsSync(join(macDir, 'secrets.key.meta'))).toBe(true);
      expect(storedHex).toBe(originalKeyHex);
      for (const call of capturedCalls) {
        expect(call.argv.join(' ')).not.toContain(originalKeyHex);
      }
      opened.dispose();

      // Reopen using only keychain + secrets.key.meta
      const reopened = await EncryptedSecretsStore.open(macDir, {
        platform: 'darwin',
        env: {},
        keychainRunner: macRunner,
      });
      expect(reopened.masterKeyStorageStatus()).toEqual({
        storage: 'keychain',
        backend: 'macos-keychain',
        hardened: true,
      });
      expect(reopened.get('OPENAI_API_KEY')).toBe(val);
      reopened.dispose();
    } finally {
      rmSync(macDir, { recursive: true, force: true });
    }

    // 4. Interactive Linux desktop with secret-tool stores fresh master key in Secret Service without writing secrets.key
    const linuxDir = mkdtempSync(join(tmpdir(), 'gv-secrets-open-linux-'));
    try {
      let storedHex = '';
      const linuxRunner = async (argv: readonly string[], opts?: KeychainCommandOptions): Promise<KeychainCommandResult> => {
        if (argv[0] === 'secret-tool' && argv[1] === 'store') {
          storedHex = (opts?.stdin ?? '').trim();
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'secret-tool' && argv[1] === 'lookup') {
          return storedHex
            ? { exitCode: 0, stdout: `${storedHex}\n`, stderr: '' }
            : { exitCode: 1, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      };

      const opened = await EncryptedSecretsStore.open(linuxDir, {
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        keychainRunner: linuxRunner,
      });
      expect(opened.masterKeyStorageStatus()).toEqual({
        storage: 'keychain',
        backend: 'linux-secret-service',
        hardened: true,
      });
      const val = ['linux', 'fresh', 'secret', '7788'].join('_');
      opened.set('ANTHROPIC_API_KEY', val);
      expect(existsSync(join(linuxDir, 'secrets.key'))).toBe(false);
      expect(existsSync(join(linuxDir, 'secrets.key.meta'))).toBe(true);
      expect(storedHex).toMatch(/^[0-9a-f]{64}$/i);
      opened.dispose();

      const reopened = await EncryptedSecretsStore.open(linuxDir, {
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        keychainRunner: linuxRunner,
      });
      expect(reopened.get('ANTHROPIC_API_KEY')).toBe(val);
      reopened.dispose();
    } finally {
      rmSync(linuxDir, { recursive: true, force: true });
    }
  });

  test('MacOsKeychainBackend rejects non-SecKeychain security -i errors on stderr even when exitCode is 0', () => {
    const key = Buffer.alloc(32, 0xab);
    const lockedBackend = new MacOsKeychainBackend({
      platform: 'darwin',
      ignoreHeadlessCheck: true,
      runner: () => ({
        exitCode: 0,
        stdout: '',
        stderr: 'security: User interaction is not allowed.\n',
      }),
    });
    expect(() => lockedBackend.setMasterKey(key)).toThrow(OsKeychainError);

    const genericErrBackend = new MacOsKeychainBackend({
      platform: 'darwin',
      ignoreHeadlessCheck: true,
      runner: () => ({
        exitCode: 0,
        stdout: '',
        stderr: 'security: unable to open keychain\n',
      }),
    });
    expect(() => genericErrBackend.setMasterKey(key)).toThrow(OsKeychainError);
  });

  test('set() and delete() do not self-deadlock when another process wrote plaintext secrets.key and secrets.enc before keychain migration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kc-reentrant-lock-'));
    try {
      const kc = new MemoryKeychainBackend({ name: 'test-reentrant-kc' });
      // Store constructed on empty dir (no secrets.enc yet, keychain available)
      const store = new EncryptedSecretsStore(dir, { keychain: kc });

      // Another process writes plaintext secrets.key + secrets.enc using file mode
      const fileWriter = new EncryptedSecretsStore(dir, { keyStorage: 'file' });
      const firstVal = ['external', 'writer', 'val', '101'].join('_');
      fileWriter.set('OPENAI_API_KEY', firstVal);
      fileWriter.dispose();
      expect(existsSync(join(dir, 'secrets.key'))).toBe(true);

      // set() acquires initLockPath + lockPath, reloads secrets.enc, and migrates plaintext secrets.key in-place without re-entrant SQLITE_BUSY deadlock
      const secondVal = ['migrated', 'write', 'val', '202'].join('_');
      const startSet = performance.now();
      store.set('ANTHROPIC_API_KEY', secondVal);
      const setElapsedMs = performance.now() - startSet;
      expect(setElapsedMs).toBeLessThan(5_000);
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(true);
      expect(store.get('OPENAI_API_KEY')).toBe(firstVal);
      expect(store.get('ANTHROPIC_API_KEY')).toBe(secondVal);
      store.dispose();

      // Sibling path: delete() after another process creates plaintext secrets.key + secrets.enc in a fresh dir
      const dir2 = mkdtempSync(join(tmpdir(), 'gv-kc-reentrant-del-'));
      try {
        const kc2 = new MemoryKeychainBackend({ name: 'test-reentrant-del-kc' });
        const store2 = new EncryptedSecretsStore(dir2, { keychain: kc2 });

        const fileWriter2 = new EncryptedSecretsStore(dir2, { keyStorage: 'file' });
        fileWriter2.set('OPENAI_API_KEY', firstVal);
        fileWriter2.dispose();
        expect(existsSync(join(dir2, 'secrets.key'))).toBe(true);

        const startDel = performance.now();
        expect(store2.delete('OPENAI_API_KEY')).toBe(true);
        const delElapsedMs = performance.now() - startDel;
        expect(delElapsedMs).toBeLessThan(5_000);
        expect(existsSync(join(dir2, 'secrets.key'))).toBe(false);
        expect(existsSync(join(dir2, 'secrets.key.meta'))).toBe(true);
        expect(store2.has('OPENAI_API_KEY')).toBe(false);
        store2.dispose();
      } finally {
        rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('deriveVaultKeychainSlotId normalizes trailing backslashes and case on win32/darwin, and DPAPI refuses symlink blobs', async () => {
    // Windows case & trailing backslash normalization
    const winSlotA = deriveVaultKeychainSlotId('C:\\Users\\Alice\\.goodvibes\\v4\\', 'win32');
    const winSlotB = deriveVaultKeychainSlotId('c:\\users\\alice\\.goodvibes\\v4', 'win32');
    const winSlotC = deriveVaultKeychainSlotId('C:/Users/Alice/.goodvibes/v4/', 'win32');
    expect(winSlotA).toBe(winSlotB);
    expect(winSlotA).toBe(winSlotC);

    // macOS case-insensitive normalization
    const macSlotA = deriveVaultKeychainSlotId('/Users/Alice/.goodvibes/v4/', 'darwin');
    const macSlotB = deriveVaultKeychainSlotId('/users/alice/.goodvibes/v4', 'darwin');
    expect(macSlotA).toBe(macSlotB);

    // DPAPI backends refuse symlinked secrets.key.dpapi blob files
    const dir = mkdtempSync(join(tmpdir(), 'gv-dpapi-sym-'));
    try {
      const targetBlob = join(dir, 'real.dpapi');
      const linkBlob = join(dir, 'secrets.key.dpapi');
      writeFileSync(targetBlob, Buffer.from('dGVzdA==', 'utf8'));
      symlinkSync(targetBlob, linkBlob);

      const syncDpapi = new WindowsDpapiKeychainBackend({
        dataDir: dir,
        platform: 'win32',
        ignoreHeadlessCheck: true,
        runner: () => ({ exitCode: 0, stdout: '00'.repeat(32), stderr: '' }),
      });
      expect(() => syncDpapi.getMasterKey()).toThrow(OsKeychainError);

      const asyncDpapi = new AsyncWindowsDpapiKeychainBackend({
        dataDir: dir,
        platform: 'win32',
        ignoreHeadlessCheck: true,
        runner: async () => ({ exitCode: 0, stdout: '00'.repeat(32), stderr: '' }),
      });
      await expect(asyncDpapi.getMasterKey()).rejects.toThrow(OsKeychainError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
