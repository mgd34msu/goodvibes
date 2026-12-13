import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EncryptedSecretsStore, SecretStoreUnreadableError } from './index.ts';

describe('@goodvibes/secrets', () => {
  test('encrypts secrets at rest with AES-256-GCM, enforces credential scope, and reloads cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const tokenVal = ['gv', 'test', 'openai', 'secret', '99999'].join('_');
      const meta = store.set('OPENAI_API_KEY', tokenVal);
      expect(meta.key).toBe('OPENAI_API_KEY');

      // On-disk file must be encrypted (never contain plaintext)
      const onDisk = readFileSync(join(dir, 'secrets.enc'), 'utf8');
      expect(onDisk).not.toContain(tokenVal);

      // Reopen from disk
      const reopened = new EncryptedSecretsStore(dir);
      expect(reopened.get('OPENAI_API_KEY')).toBe(tokenVal);
      expect(reopened.resolveRef('secret://OPENAI_API_KEY')).toBe(tokenVal);
      expect(reopened.resolveRef('goodvibes://secrets/goodvibes/OPENAI_API_KEY')).toBe(tokenVal);
      expect(JSON.stringify(reopened.list())).not.toContain(tokenVal);

      // Credential scope registry prevents downgrading daemon-needed keys to surface-local
      const authMeta = reopened.set('OPENAI_API_KEY', 'tok_abcdef123456', 'surface-local');
      expect(authMeta.scope).toBe('daemon-needed');

      expect(reopened.delete('OPENAI_API_KEY')).toBe(true);
      expect(reopened.has('OPENAI_API_KEY')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces strict GCM tag/IV lengths, refuses keyfile minting on read, reloads across processes, env precedence, and extracts JSON vault leaves', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-hard-'));
    try {
      const a = new EncryptedSecretsStore(dir);
      const b = new EncryptedSecretsStore(dir);
      const valA = ['vault', 'secret', 'alpha', '111'].join('_');
      const valB = ['vault', 'secret', 'beta', '222'].join('_');
      const nestedPass = ['imap', 'pass', 'nested', '9876'].join('_');

      a.set('OPENAI_API_KEY', valA);
      // Store B sees A's write and preserves it when writing another key (no cross-process clobbering)
      expect(b.get('OPENAI_API_KEY')).toBe(valA);
      b.set('ANTHROPIC_API_KEY', valB);
      expect(a.get('ANTHROPIC_API_KEY')).toBe(valB);

      // env > store precedence (ignoring whitespace-only env values)
      expect(a.resolveRef('OPENAI_API_KEY', { OPENAI_API_KEY: '  env_override_val  ' })).toBe('env_override_val');
      expect(a.resolveRef('OPENAI_API_KEY', { OPENAI_API_KEY: '   ' })).toBe(valA);

      // Nested JSON vault blobs extract sensitive leaf values for daemon-wide redaction
      // while benign enum metadata (authMethod: 'plain', auth: 'oauth2', algorithm: 'ed25519') must NOT pollute redaction!
      const cscVal = ['987', '654'].join('');
      a.set(
        'email.account.acct_1',
        JSON.stringify({
          host: 'imap.example.com',
          authMethod: 'plain',
          auth: 'oauth2',
          algorithm: 'ed25519',
          password: nestedPass,
          security_code: cscVal,
        }),
      );
      const redactionVals = a.allSecretValuesForRedaction();
      expect(redactionVals).toContain(nestedPass);
      expect(redactionVals).toContain(cscVal);
      expect(redactionVals).not.toContain('plain');
      expect(redactionVals).not.toContain('oauth2');
      expect(redactionVals).not.toContain('ed25519');

      // Tampered truncated GCM auth tag is rejected
      const encPath = join(dir, 'secrets.enc');
      const env = JSON.parse(readFileSync(encPath, 'utf8')) as { version: number; iv: string; tag: string; ciphertext: string };
      writeFileSync(encPath, JSON.stringify({ ...env, tag: Buffer.alloc(8).toString('base64') }), 'utf8');
      expect(() => new EncryptedSecretsStore(dir)).toThrow(SecretStoreUnreadableError);

      // Tampered full 16-byte GCM auth tag is rejected as SecretStoreUnreadableError (not raw OpenSSL error)
      const badTag = Buffer.from(env.tag, 'base64');
      badTag[0] = (badTag[0]! ^ 0xff) & 0xff;
      writeFileSync(encPath, JSON.stringify({ ...env, tag: badTag.toString('base64') }), 'utf8');
      expect(() => new EncryptedSecretsStore(dir)).toThrow(SecretStoreUnreadableError);

      // Flipped ciphertext byte is rejected as SecretStoreUnreadableError
      const badCt = Buffer.from(env.ciphertext, 'base64');
      badCt[0] = (badCt[0]! ^ 0xff) & 0xff;
      writeFileSync(encPath, JSON.stringify({ ...env, ciphertext: badCt.toString('base64') }), 'utf8');
      expect(() => new EncryptedSecretsStore(dir)).toThrow(SecretStoreUnreadableError);

      // Wrong 32-byte master key is rejected as SecretStoreUnreadableError
      writeFileSync(encPath, JSON.stringify(env), 'utf8');
      const origKey = readFileSync(join(dir, 'secrets.key'), 'utf8');
      const wrongKey = origKey.startsWith('0') ? `1${origKey.slice(1)}` : `0${origKey.slice(1)}`;
      writeFileSync(join(dir, 'secrets.key'), wrongKey, 'utf8');
      expect(() => new EncryptedSecretsStore(dir)).toThrow(SecretStoreUnreadableError);

      // A-R4 #11 + A-R6 #6.5: genuine cross-process SQLite BEGIN IMMEDIATE lock contention & clean handoff on secrets.lock.sqlite
      writeFileSync(join(dir, 'secrets.key'), origKey, 'utf8');
      const lockDbPath = join(dir, 'secrets.lock.sqlite');
      const lockDb = new Database(lockDbPath);
      const indexPath = resolve(import.meta.dir, 'index.ts');
      const childScript = `
        import { Database } from 'bun:sqlite';
        import { EncryptedSecretsStore } from ${JSON.stringify(indexPath)};
        const dir = process.argv[1];
        const lockPath = process.argv[2];
        const probe = new Database(lockPath);
        probe.exec('PRAGMA busy_timeout = 0;');
        let busyCaught = false;
        try {
          probe.exec('BEGIN IMMEDIATE;');
          probe.exec('ROLLBACK;');
        } catch (err) {
          busyCaught = String(err).includes('BUSY') || String(err).includes('locked');
        } finally {
          probe.close();
        }
        if (!busyCaught) {
          console.error('Expected SQLITE_BUSY while parent holds BEGIN IMMEDIATE');
          process.exit(2);
        }
        console.log('CONTENDED');
        const store = new EncryptedSecretsStore(dir);
        store.set('GITHUB_TOKEN', 'gh_reaped_lock_val_123456');
        console.log('WRITTEN');
      `;
      let lockReleased = false;
      try {
        lockDb.exec('PRAGMA journal_mode = DELETE;');
        lockDb.exec('CREATE TABLE IF NOT EXISTS _secrets_lock (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, updated_at INTEGER NOT NULL);');
        lockDb.exec('BEGIN IMMEDIATE;');

        const child = Bun.spawn([process.execPath, '-e', childScript, dir, lockDbPath], {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const stdoutReader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let childOut = '';
        while (!childOut.includes('CONTENDED\n')) {
          const { value, done } = await stdoutReader.read();
          if (done) break;
          childOut += decoder.decode(value, { stream: true });
        }
        expect(childOut).toContain('CONTENDED');

        // While parent still holds BEGIN IMMEDIATE, child's store.set() cannot bypass the lock
        expect(new EncryptedSecretsStore(dir).get('GITHUB_TOKEN')).toBeUndefined();

        // Release parent's BEGIN IMMEDIATE transaction so child's blocked store.set() acquires the lock and completes
        lockDb.exec('ROLLBACK;');
        lockDb.close();
        lockReleased = true;

        while (true) {
          const { value, done } = await stdoutReader.read();
          if (done) break;
          childOut += decoder.decode(value, { stream: true });
        }
        childOut += decoder.decode();
        const childErr = await new Response(child.stderr).text();
        const exitCode = await child.exited;
        expect(childErr).toBe('');
        expect(exitCode).toBe(0);
        expect(childOut).toContain('WRITTEN');
      } finally {
        if (!lockReleased) {
          try { lockDb.exec('ROLLBACK;'); } catch { /* ignore */ }
          try { lockDb.close(); } catch { /* ignore */ }
        }
      }
      const recovered = new EncryptedSecretsStore(dir);
      expect(recovered.get('GITHUB_TOKEN')).toBe('gh_reaped_lock_val_123456');

      // Corrupt keyfile (trailing garbage beyond 64 hex chars) is rejected
      writeFileSync(join(dir, 'secrets.key'), `${origKey}zzzz`, 'utf8');
      expect(() => new EncryptedSecretsStore(dir)).toThrow(SecretStoreUnreadableError);

      // Missing keyfile with existing secrets.enc refuses to mint a fresh key on read
      unlinkSync(join(dir, 'secrets.key'));
      expect(() => new EncryptedSecretsStore(dir)).toThrow(SecretStoreUnreadableError);
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects prototype-pollution secret keys and uses own-property lookup in resolveRef (Area 7 R4 Finding 6)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-r4-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const val = ['gv', 'safe', 'secret', '777'].join('_');
      store.set('toString', val);

      // Reserved prototype keys rejected across all store operations
      for (const badKey of ['__proto__', 'constructor', 'prototype', '  __proto__  ', ' constructor ']) {
        expect(() => store.set(badKey, 'x')).toThrow('Invalid secret key format');
        expect(() => store.get(badKey)).toThrow('Invalid secret key format');
        expect(() => store.has(badKey)).toThrow('Invalid secret key format');
        expect(() => store.delete(badKey)).toThrow('Invalid secret key format');
        expect(() => store.resolveRef(badKey, {})).toThrow('Invalid secret key format');
      }

      // resolveRef must ignore inherited Object.prototype properties on env (no TypeError on .trim())
      expect(store.resolveRef('toString', {})).toBe(val);
      expect(store.resolveRef('valueOf', {})).toBeUndefined();
      expect(store.resolveRef('hasOwnProperty', {})).toBeUndefined();
      // Own string property on env still wins with env > store precedence
      expect(store.resolveRef('toString', { toString: '  own_env_override  ' })).toBe('own_env_override');
      expect(store.resolveRef('toString', { toString: '   ' })).toBe(val);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Area 7 R7 Finding 8: extracts space-delimited JSON vault keys into allSecretValuesForRedaction()', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-r7-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const secCode = ['48', '29'].join('');
      const apiKeyVal = ['vault', 'space', 'api', '999'].join('_');
      const pwdVal = ['vault', 'space', 'pwd', '888'].join('_');
      store.set(
        'payment_bundle',
        JSON.stringify({
          'card security code': secCode,
          'my api key': apiKeyVal,
          'user password': pwdVal,
          'my api key name': 'prod-key-label',
          'card security code status': 'verified',
        }),
      );
      const redactedValues = store.allSecretValuesForRedaction();
      expect(redactedValues).toContain(secCode);
      expect(redactedValues).toContain(apiKeyVal);
      expect(redactedValues).toContain(pwdVal);
      expect(redactedValues).not.toContain('prod-key-label');
      expect(redactedValues).not.toContain('verified');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Area 7 R14 P2-4: refuses write on swapped secrets.key without corrupting secrets.enc and atomically restores deleted secrets.key from cached masterKey', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-r14-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const val1 = ['gv', 'r14', 'orig', 'val', '111'].join('_');
      const val2 = ['gv', 'r14', 'next', 'val', '222'].join('_');
      const val3 = ['gv', 'r14', 'restored', 'val', '333'].join('_');
      store.set('OPENAI_API_KEY', val1);

      const keyPath = join(dir, 'secrets.key');
      const encPath = join(dir, 'secrets.enc');
      const origKeyHex = readFileSync(keyPath, 'utf8').trim();
      const origEncSnapshot = readFileSync(encPath, 'utf8');

      // 1. Key swap while masterKey is cached: write MUST throw SecretStoreUnreadableError and leave secrets.enc intact
      const swappedKeyHex = origKeyHex.startsWith('0') ? `1${origKeyHex.slice(1)}` : `0${origKeyHex.slice(1)}`;
      writeFileSync(keyPath, swappedKeyHex, 'utf8');
      expect(() => store.set('ANTHROPIC_API_KEY', val2)).toThrow(SecretStoreUnreadableError);
      expect(readFileSync(encPath, 'utf8')).toBe(origEncSnapshot);

      // Restoring the original key proves secrets.enc was never corrupted or re-encrypted under the swapped key
      writeFileSync(keyPath, origKeyHex, 'utf8');
      expect(new EncryptedSecretsStore(dir).get('OPENAI_API_KEY')).toBe(val1);
      expect(new EncryptedSecretsStore(dir).get('ANTHROPIC_API_KEY')).toBeUndefined();

      // 2. Deleted secrets.key while masterKey is cached: write atomically restores secrets.key from cached masterKey
      unlinkSync(keyPath);
      expect(existsSync(keyPath)).toBe(false);
      store.set('ANTHROPIC_API_KEY', val3);
      expect(existsSync(keyPath)).toBe(true);
      expect(readFileSync(keyPath, 'utf8').trim()).toBe(origKeyHex);

      // Fresh store reads both original and newly written secrets cleanly with the restored keyfile
      const reopened = new EncryptedSecretsStore(dir);
      expect(reopened.get('OPENAI_API_KEY')).toBe(val1);
      expect(reopened.get('ANTHROPIC_API_KEY')).toBe(val3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Area 7 R16 P3-2: collectRedactionStringsFromValue extracts bare Bearer and Basic tokens while skipping benign enum words', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-r16-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const bearerBare = ['r16', 'bearer', 'bare', 'tok', '9911'].join('_');
      const basicBare = ['r16', 'basic', 'bare', 'cred', '8822'].join('_');
      const rawBearerBare = ['r16', 'raw', 'bearer', 'tok', '7733'].join('_');

      store.set(
        'mcp.demo',
        JSON.stringify({
          headers: {
            Authorization: `Bearer ${bearerBare}`,
          },
          credential: `Basic ${basicBare}`,
          authToken: 'Bearer plain',
        }),
      );
      store.set('OPENAI_API_KEY', `Bearer ${rawBearerBare}`);

      const values = store.allSecretValuesForRedaction();
      expect(values).toContain(`Bearer ${bearerBare}`);
      expect(values).toContain(bearerBare);
      expect(values).toContain(`Basic ${basicBare}`);
      expect(values).toContain(basicBare);
      expect(values).toContain(rawBearerBare);
      expect(values).not.toContain('plain');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
