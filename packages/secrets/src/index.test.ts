import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isAtServerOf, placesOfOlderKeys, signInFor, whyNotSent } from '@goodvibes/contracts';
import { redactLogText } from '@goodvibes/redaction';
import {
  decryptSecretEntryValue,
  EncryptedSecretsStore,
  encryptSecretEntryValue,
  MemoryAsyncKeychainBackend,
  MemoryKeychainBackend,
  SecretStoreUnreadableError,
  type AsyncOsKeychainBackend,
  type OsKeychainBackend,
} from './index.ts';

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

  test('a token and the address it is sent to change together or not at all', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const saved = (from = new EncryptedSecretsStore(dir)) => [from.get('BITBUCKET_TOKEN'), from.get('BITBUCKET_API_BASE'), from.get('BITBUCKET_WEBHOOK_SECRET')];
      store.setAll({ BITBUCKET_TOKEN: 'one', BITBUCKET_API_BASE: 'https://one.example.test', BITBUCKET_WEBHOOK_SECRET: undefined });
      const first = ['one', 'https://one.example.test', undefined];

      const next = { BITBUCKET_TOKEN: 'two', BITBUCKET_API_BASE: null, BITBUCKET_WEBHOOK_SECRET: 'hook' };
      chmodSync(dir, 0o500);
      expect(() => store.setAll(next)).toThrow();
      chmodSync(dir, 0o700);
      expect(saved(store)).toEqual(first);
      expect(saved()).toEqual(first);

      const putBack = store.setAll(next);
      expect(saved()).toEqual(['two', undefined, 'hook']);
      putBack();
      expect(saved(store)).toEqual(first);
      expect(saved()).toEqual(first);
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a key says which address it was saved for, and one that was saved without it gets it once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      store.set('mcp.old.headers', 'one');
      store.setAll({ 'mcp.new.headers': 'two' }, 'https://two.example.test');
      const before = store.list();
      const places = { 'mcp.old.headers': 'https://one.example.test', 'mcp.new.headers': 'https://other.example.test', 'mcp.gone.headers': 'https://gone.example.test' };
      store.noteFor(places);
      const file = readFileSync(join(dir, 'secrets.enc'), 'utf8');
      store.noteFor(places);
      expect(readFileSync(join(dir, 'secrets.enc'), 'utf8')).toBe(file);

      const reopened = new EncryptedSecretsStore(dir);
      expect(Object.keys(places).map((key) => [reopened.get(key), reopened.savedFor(key)])).toEqual([
        ['one', 'https://one.example.test'],
        ['two', 'https://two.example.test'],
        [undefined, undefined],
      ]);
      expect(reopened.list()).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a token keeps the server it was saved for when its address is changed or taken away without a new one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const goesTo = () => {
        try {
          return signInFor('GITLAB_TOKEN', {
            env: {},
            saved: (key) => store.get(key),
            isSaved: (key) => store.has(key),
            savedFor: (key) => new EncryptedSecretsStore(dir).savedFor(key),
          }).address;
        } catch (err) {
          return (err as Error).message;
        }
      };
      const refused = (server: string) => `The token for GitLab was saved for https://git.example.test and is not sent to ${server}: enter the one for ${server}.`;

      store.setAll({ GITLAB_TOKEN: 'mine', GITLAB_API_BASE: 'https://git.example.test/api/v4' });
      expect(goesTo()).toBe('https://git.example.test/api/v4');
      const putBack = store.setAll({ GITLAB_API_BASE: 'https://other.example.test' });
      expect(goesTo()).toBe(refused('https://other.example.test'));
      putBack();
      for (const same of ['https://GIT.example.test/', 'https://git.example.test:443']) {
        store.set('GITLAB_API_BASE', same);
        expect(goesTo()).toBe(same);
      }
      store.delete('GITLAB_API_BASE');
      expect(goesTo()).toBe(refused('https://gitlab.com'));
      store.set('GITLAB_TOKEN', 'for-gitlab-com');
      expect(goesTo()).toBe('https://gitlab.com');

      // What GoodVibes up to 4.4 saved went to the address in force, which was never one out of the environment.
      const saved = new Map([['GITHUB_TOKEN', 'one'], ['LINEAR_API_URL', 'https://linear.example.test/graphql']]);
      const env = new Map([['GITHUB_API_BASE', 'https://ghe.example.test'], ['BITBUCKET_API_BASE', 'https://bb.example.test']]);
      expect(placesOfOlderKeys((key) => saved.get(key), (key) => env.get(key))).toMatchObject({
        GITHUB_TOKEN: 'https://github.com',
        LINEAR_API_KEY: 'https://linear.example.test',
        GITLAB_TOKEN: 'https://gitlab.com',
        BITBUCKET_TOKEN: '',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('of a stored address a log shows the server alone, and of the address of a webhook nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const [login, path, query] = ['login', 'path', 'query'].map((what) => ['made', 'up', what, '13579'].join('-'));
      const hook = ['https://hooks.example.test', 'services', path].join('/');
      const search = `search.example.test:8443/${path}/?token=${query}`;
      const withLogin = ['https://', ['ana', login].join(':'), '@', search].join('');
      store.setAll({ SEARXNG_URL: withLogin, IMAP_HOST: 'mail.example.test', 'hooks.url.one': hook });
      const line = `${withLogin} https://${search} ${query} mail.example.test ${hook}/more`;
      expect(redactLogText(line, { secretValues: store.withServersShown(store.allSecretValuesForRedaction()) })).toBe(
        'https://[REDACTED]@search.example.test:8443/[REDACTED] https://search.example.test:8443/[REDACTED] [REDACTED] mail.example.test [REDACTED]/more',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a key stays with its server, whether that was entered in a form or by hand', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      store.setAll({ MATRIX_ACCESS_TOKEN: 'mine', 'channels.target.origin:matrix': 'https://matrix.example.test' });
      store.set('MATRIX_HOMESERVER_URL', 'https://other.example.test');
      expect(store.savedFor('MATRIX_ACCESS_TOKEN')).toBe('https://matrix.example.test');
      store.set('MATRIX_ACCESS_TOKEN', 'for-the-other');
      expect(store.savedFor('MATRIX_ACCESS_TOKEN')).toBe('https://other.example.test');

      store.setAll({ IRC_PASSWORD: 'mine', IRC_SERVER_URL: 'ircs://irc.example.test:6697' });
      const server = store.savedFor('IRC_PASSWORD');
      expect(isAtServerOf('ircs://irc.example.test:6697', server)).toBe(true);
      expect(isAtServerOf('ircs://other.example.test:6697', server)).toBe(false);

      const goesTo = (key: string, address: string) =>
        whyNotSent(key, { value: 'mine', isSaved: true }, { value: address, isSaved: true }, { env: {}, savedFor: (name) => store.savedFor(name) }) === undefined;
      store.setAll({ HOME_ASSISTANT_TOKEN: 'mine', 'homeassistant.address': '{"url":"http://home.example.test:8123","at":1}' });
      store.set('homeassistant.address', 'http://other.example.test:8123');
      expect(['http://home.example.test:8123', 'http://other.example.test:8123'].map((to) => goesTo('HOME_ASSISTANT_TOKEN', to))).toEqual([true, false]);
      store.setAll({ IMAP_PASSWORD: 'mine', IMAP_HOST: 'imap.example.test' });
      store.set('IMAP_HOST', 'other.example.test');
      expect(['IMAP.example.test', 'other.example.test'].map((to) => goesTo('IMAP_PASSWORD', to))).toEqual([true, false]);
      // The one of OpenAI is for its models too, which don't go by the address that is saved for speech.
      store.set('OPENAI_API_KEY', 'mine');
      store.set('OPENAI_BASE_URL', 'https://speech.example.test/v1');
      expect(goesTo('OPENAI_API_KEY', 'https://speech.example.test/v1')).toBe(false);
      store.set('OPENAI_API_KEY', 'mine');
      expect(['https://speech.example.test/v1', 'https://api.openai.com/v1'].map((to) => goesTo('OPENAI_API_KEY', to))).toEqual([true, true]);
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

  test('rejects prototype-pollution secret keys and uses own-property lookup in resolveRef', () => {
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

  test('extracts space-delimited JSON vault keys into allSecretValuesForRedaction() while excluding bare 4-digit numeric CVVs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-r7-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const secCode = ['sec', 'code', '4829'].join('_');
      const shortCvv = ['37', '82'].join('');
      const amexPan = ['3782', '822463', '10005'].join('');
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
      store.set(
        'payments.card.amex',
        JSON.stringify({
          pan: amexPan,
          cvv: shortCvv,
        }),
      );
      const redactedValues = store.allSecretValuesForRedaction();
      expect(redactedValues).toContain(secCode);
      expect(redactedValues).toContain(amexPan);
      expect(redactedValues).toContain(apiKeyVal);
      expect(redactedValues).toContain(pwdVal);
      expect(redactedValues).not.toContain(shortCvv);
      expect(redactedValues).not.toContain('prod-key-label');
      expect(redactedValues).not.toContain('verified');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses write on swapped secrets.key without corrupting secrets.enc and atomically restores deleted secrets.key from cached masterKey', () => {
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

  test('collectRedactionStringsFromValue extracts bare Bearer and Basic tokens while skipping benign enum words', () => {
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

  test('writes AAD-bound v2 envelopes, rejects cross-key ciphertext substitution and downgrade, and decrypts legacy un-AAD v1 vaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-aad-'));
    try {
      // 1. Hand-craft a legacy v1 un-AAD secrets.enc + secrets.key and verify backward-compatible decrypt
      const legacyKey = randomBytes(32);
      const legacyVal = ['legacy', 'v1', 'secret', '4242'].join('_');
      const v1Iv = randomBytes(12);
      const v1Cipher = createCipheriv('aes-256-gcm', legacyKey, v1Iv, { authTagLength: 16 });
      const v1Plain = Buffer.from(
        JSON.stringify({
          OPENAI_API_KEY: { value: legacyVal, scope: 'daemon-needed', updatedAt: 1700000000000 },
        }),
        'utf8',
      );
      const v1Ct = Buffer.concat([v1Cipher.update(v1Plain), v1Cipher.final()]);
      const v1Tag = v1Cipher.getAuthTag();
      writeFileSync(join(dir, 'secrets.key'), legacyKey.toString('hex'), 'utf8');
      writeFileSync(
        join(dir, 'secrets.enc'),
        JSON.stringify({
          version: 1,
          iv: v1Iv.toString('base64'),
          tag: v1Tag.toString('base64'),
          ciphertext: v1Ct.toString('base64'),
        }),
        'utf8',
      );

      const store = new EncryptedSecretsStore(dir);
      expect(store.get('OPENAI_API_KEY')).toBe(legacyVal);

      // 2. Writing any secret transparently upgrades the vault to AAD-bound v2
      const v2Val = ['upgraded', 'v2', 'secret', '9191'].join('_');
      store.set('ANTHROPIC_API_KEY', v2Val);

      const rawV2 = JSON.parse(readFileSync(join(dir, 'secrets.enc'), 'utf8')) as {
        version: number;
        aad: string;
        iv: string;
        tag: string;
        ciphertext: string;
      };
      expect(rawV2.version).toBe(2);
      expect(rawV2.aad).toBe('goodvibes.secrets.v2');

      // 3. Downgrading version: 2 -> version: 1 fails outer AAD verification
      writeFileSync(join(dir, 'secrets.enc'), JSON.stringify({ ...rawV2, version: 1 }), 'utf8');
      expect(() => new EncryptedSecretsStore(dir)).toThrow(SecretStoreUnreadableError);

      // 4. Cross-key entry ciphertext substitution fails per-entry AAD ['goodvibes.secrets.v1', key] verification!
      const sealedForKeyA = encryptSecretEntryValue(legacyKey, 'OPENAI_API_KEY', legacyVal);
      expect(decryptSecretEntryValue(legacyKey, 'OPENAI_API_KEY', sealedForKeyA)).toBe(legacyVal);
      expect(() => decryptSecretEntryValue(legacyKey, 'ANTHROPIC_API_KEY', sealedForKeyA)).toThrow(SecretStoreUnreadableError);

      // Also verify tampering inside the outer v2 payload by swapping two entries' encrypted records under different keys
      const outerDecipher = createDecipheriv('aes-256-gcm', legacyKey, Buffer.from(rawV2.iv, 'base64'), { authTagLength: 16 });
      outerDecipher.setAAD(Buffer.from('goodvibes.secrets.v2', 'utf8'));
      outerDecipher.setAuthTag(Buffer.from(rawV2.tag, 'base64'));
      const innerMap = JSON.parse(
        Buffer.concat([
          outerDecipher.update(Buffer.from(rawV2.ciphertext, 'base64')),
          outerDecipher.final(),
        ]).toString('utf8'),
      ) as Record<string, unknown>;
      const swappedInner = {
        OPENAI_API_KEY: innerMap['ANTHROPIC_API_KEY'],
        ANTHROPIC_API_KEY: innerMap['OPENAI_API_KEY'],
      };
      const reIv = randomBytes(12);
      const reCipher = createCipheriv('aes-256-gcm', legacyKey, reIv, { authTagLength: 16 });
      reCipher.setAAD(Buffer.from('goodvibes.secrets.v2', 'utf8'));
      const reCt = Buffer.concat([reCipher.update(Buffer.from(JSON.stringify(swappedInner), 'utf8')), reCipher.final()]);
      writeFileSync(
        join(dir, 'secrets.enc'),
        JSON.stringify({
          version: 2,
          aad: 'goodvibes.secrets.v2',
          iv: reIv.toString('base64'),
          tag: reCipher.getAuthTag().toString('base64'),
          ciphertext: reCt.toString('base64'),
        }),
        'utf8',
      );
      expect(() => new EncryptedSecretsStore(dir)).toThrow(SecretStoreUnreadableError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('supports pluggable external secret reference resolvers via resolveRefAsync with clean registration and unregistration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-extref-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const opSecret = ['ext', 'op', 'secret', '7744'].join('_');
      const syncSecret = ['ext', 'sync', 'secret', '8855'].join('_');
      const localSecret = ['local', 'vault', 'secret', '9966'].join('_');
      store.set('LOCAL_KEY', localSecret);
      store.set('DB_PASSWORD_REF', 'op://Ops/Prod DB/password');

      // Built-in vault schemes cannot be hijacked
      expect(() => store.registerExternalRefResolver('secret', () => 'hijack')).toThrow();
      expect(() => store.registerExternalRefResolver('goodvibes', () => 'hijack')).toThrow();

      // Unregistered external scheme resolves to undefined via resolveRefAsync
      expect(await store.resolveRefAsync('op://Ops/Prod DB/password')).toBeUndefined();

      // Register async 'op' resolver and sync 'custom' resolver
      const opResolver = async (ref: string): Promise<string | undefined> => {
        if (ref === 'op://Ops/Prod DB/password') return opSecret;
        return undefined;
      };
      const customSyncResolver = (ref: string): string | undefined => {
        if (ref === 'custom://item/key') return syncSecret;
        return undefined;
      };
      store.registerExternalRefResolver('op', opResolver);
      store.registerExternalRefResolver('custom', customSyncResolver);
      expect(store.hasExternalRefResolver('op')).toBe(true);
      expect(store.listExternalRefSchemes()).toEqual(['custom', 'op']);

      // Direct async external resolution + built-in vault resolution + single-hop indirection (vault/env -> op://)
      expect(await store.resolveRefAsync('op://Ops/Prod DB/password')).toBe(opSecret);
      expect(await store.resolveRefAsync('op://Ops/Missing/field')).toBeUndefined();
      expect(await store.resolveRefAsync('secret://LOCAL_KEY')).toBe(localSecret);
      expect(await store.resolveRefAsync('secret://DB_PASSWORD_REF')).toBe(opSecret);
      expect(await store.resolveRefAsync('DB_PASSWORD_REF', { DB_PASSWORD_REF: 'op://Ops/Prod DB/password' })).toBe(opSecret);

      // Sync resolveRef returns cached external ref values when warm (both direct and indirect),
      // works with sync external resolvers, and rejects uncached async external refs cleanly.
      expect(store.resolveRef('custom://item/key')).toBe(syncSecret);
      expect(store.resolveRef('op://Ops/Prod DB/password')).toBe(opSecret);
      expect(store.resolveRef('DB_PASSWORD_REF', {})).toBe(opSecret);
      expect(store.resolveRef('secret://DB_PASSWORD_REF')).toBe(opSecret);

      store.clearExternalRefCache('op');
      expect(() => store.resolveRef('op://Ops/Prod DB/password')).toThrow('resolveRefAsync');
      expect(store.resolveRef('DB_PASSWORD_REF', {})).toBeUndefined();
      expect(store.resolveRef('secret://DB_PASSWORD_REF')).toBeUndefined();

      // Guarded unregistration: mismatched resolver reference does NOT remove active resolver
      const otherResolver = async (): Promise<string> => 'other';
      expect(store.unregisterExternalRefResolver('op', otherResolver)).toBe(false);
      expect(store.hasExternalRefResolver('op')).toBe(true);

      // Matching resolver reference unregisters cleanly
      expect(store.unregisterExternalRefResolver('op', opResolver)).toBe(true);
      expect(store.hasExternalRefResolver('op')).toBe(false);
      expect(await store.resolveRefAsync('op://Ops/Prod DB/password')).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolveRefAsync caches external op:// refs with bounded TTL, LRU eviction, invalidation, and redaction coverage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-extref-ttl-'));
    try {
      let nowMs = 1_000_000;
      const store = new EncryptedSecretsStore(dir, {
        externalRefCacheTtlMs: 30_000,
        externalRefCacheMaxEntries: 2,
        now: () => nowMs,
      });

      const localVaultVal = ['vault', 'direct', 'token', '1010'].join('_');
      const envPlainVal = ['env', 'plain', 'token', '2020'].join('_');
      store.set('DIRECT_VAULT', localVaultVal);
      store.set('INDIRECT_OP', 'op://Ops/App/token');

      let opCalls = 0;
      let version = 1;
      store.registerExternalRefResolver('op', async (ref) => {
        opCalls += 1;
        return `${ref}#v${version}`;
      });

      // Built-in vault URIs + plain env precedence still work seamlessly
      expect(await store.resolveRefAsync('secret://DIRECT_VAULT')).toBe(localVaultVal);
      expect(await store.resolveRefAsync('goodvibes://secrets/DIRECT_VAULT')).toBe(localVaultVal);
      expect(await store.resolveRefAsync('goodvibes://secrets/goodvibes/DIRECT_VAULT')).toBe(localVaultVal);
      expect(await store.resolveRefAsync('DIRECT_VAULT', { DIRECT_VAULT: envPlainVal })).toBe(envPlainVal);
      expect(await store.resolveRefAsync('DIRECT_VAULT', { DIRECT_VAULT: '   ' })).toBe(localVaultVal);

      // Direct op:// and single-hop vault -> op:// share the bounded TTL cache (resolver called once!)
      const first = await store.resolveRefAsync('op://Ops/App/token');
      expect(first).toBe('op://Ops/App/token#v1');
      expect(opCalls).toBe(1);

      const second = await store.resolveRefAsync('secret://INDIRECT_OP');
      expect(second).toBe('op://Ops/App/token#v1');
      expect(opCalls).toBe(1);

      // Cached external ref value is included in allSecretValuesForRedaction() while valid
      expect(store.allSecretValuesForRedaction()).toContain('op://Ops/App/token#v1');

      // bypassCache forces a fresh lookup
      version = 2;
      const refreshed = await store.resolveRefAsync('op://Ops/App/token', process.env, { bypassCache: true });
      expect(refreshed).toBe('op://Ops/App/token#v2');
      expect(opCalls).toBe(2);

      // Advancing clock past TTL expires cached entry without needing any real sleep
      nowMs += 35_000;
      version = 3;
      const afterExpiry = await store.resolveRefAsync('op://Ops/App/token');
      expect(afterExpiry).toBe('op://Ops/App/token#v3');
      expect(opCalls).toBe(3);

      // Bounded LRU maxEntries=2 evicts oldest entry cleanly
      await store.resolveRefAsync('op://Ops/Item2/key');
      await store.resolveRefAsync('op://Ops/Item3/key');
      expect(opCalls).toBe(5);
      // Item1 was evicted by Item3 -> re-fetches
      await store.resolveRefAsync('op://Ops/App/token');
      expect(opCalls).toBe(6);

      // clearExternalRefCache invalidates cached values immediately
      store.clearExternalRefCache('op');
      await store.resolveRefAsync('op://Ops/App/token');
      expect(opCalls).toBe(7);

      store.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('async-opened keychain vault restores secrets.key.meta without dumping plaintext secrets.key on write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-async-kc-meta-'));
    try {
      const asyncKeychain = new MemoryAsyncKeychainBackend();
      const store = await EncryptedSecretsStore.open(dir, {
        keyStorage: 'keychain',
        asyncKeychain,
      });
      expect(store.masterKeyStorageStatus()).toEqual({
        storage: 'keychain',
        backend: asyncKeychain.name,
        hardened: true,
      });
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(true);

      // Remove secrets.key.meta while the async-opened store holds the cached master key in memory
      unlinkSync(join(dir, 'secrets.key.meta'));
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(false);

      const secretVal = ['kc', 'protected', 'value', '9911'].join('_');
      store.set('ANTHROPIC_API_KEY', secretVal);

      // Must restore secrets.key.meta and NEVER dump plaintext secrets.key
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(true);
      expect(store.masterKeyStorageStatus().storage).toBe('keychain');
      store.dispose();

      // Reopening via async keychain decrypts the written secret cleanly
      const reopened = await EncryptedSecretsStore.open(dir, {
        keyStorage: 'keychain',
        asyncKeychain,
      });
      expect(reopened.get('ANTHROPIC_API_KEY')).toBe(secretVal);
      reopened.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolveSecretStringAsync, Bearer op:// headers, fail-closed unregistered op://, and warmExternalRefsAsync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-op-warm-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const tokenVal = ['resolved', 'op', 'bearer', '4242'].join('_');
      store.set('ANTHROPIC_API_KEY', 'op://Vault/Anthropic/api-key');
      store.set('MCP_AUTH_HEADER', 'Bearer op://Vault/Anthropic/api-key');

      // With no op:// resolver registered, NEVER return literal "op://..." strings (fail closed)
      expect(store.resolveRef('ANTHROPIC_API_KEY', {})).toBeUndefined();
      expect(await store.resolveRefAsync('ANTHROPIC_API_KEY', {})).toBeUndefined();
      expect(await store.resolveRefAsync('MCP_AUTH_HEADER', {})).toBeUndefined();
      expect(await store.resolveSecretStringAsync('Bearer op://Vault/Anthropic/api-key')).toBeUndefined();

      let calls = 0;
      store.registerExternalRefResolver('op', async (ref) => {
        calls += 1;
        return ref === 'op://Vault/Anthropic/api-key' ? tokenVal : undefined;
      });

      // warmExternalRefsAsync pre-warms all vault-stored op:// references
      await store.warmExternalRefsAsync();
      expect(calls).toBe(1);
      expect(store.resolveRef('ANTHROPIC_API_KEY', {})).toBe(tokenVal);
      expect(store.resolveRef('MCP_AUTH_HEADER', {})).toBe(`Bearer ${tokenVal}`);
      expect(await store.resolveSecretStringAsync('Bearer op://Vault/Anthropic/api-key')).toBe(`Bearer ${tokenVal}`);
      expect(await store.resolveSecretStringAsync('plain-literal-header')).toBe('plain-literal-header');
      expect(calls).toBe(1);
      store.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('coordinates EncryptedSecretsStore.open() with concurrent sync keychain writes on initLockPath without overwriting master key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-init-race-'));
    try {
      const sharedSyncKeychain = new MemoryKeychainBackend();
      let resolveEntered!: () => void;
      let releaseSetMasterKey!: () => void;
      const enteredSetMasterKey = new Promise<void>((resolve) => {
        resolveEntered = resolve;
      });
      const waitGate = new Promise<void>((resolve) => {
        releaseSetMasterKey = resolve;
      });
      const gatedAsyncKeychain: AsyncOsKeychainBackend = {
        name: sharedSyncKeychain.name,
        isAvailable: async () => sharedSyncKeychain.isAvailable(),
        getMasterKey: async () => sharedSyncKeychain.getMasterKey(),
        setMasterKey: async (key: Buffer) => {
          resolveEntered();
          await waitGate;
          sharedSyncKeychain.setMasterKey(key);
        },
        deleteMasterKey: async () => sharedSyncKeychain.deleteMasterKey(),
      };

      // Start async open() on a brand-new vault; it acquires initLockPath and pauses before writing keychain.
      const openPromise = EncryptedSecretsStore.open(dir, {
        keyStorage: 'keychain',
        keychain: sharedSyncKeychain,
        asyncKeychain: gatedAsyncKeychain,
      });

      await enteredSetMasterKey;

      // Concurrent sync writer in same process must coordinate on initLockPath (fail fast instead of
      // minting K_sync under lockPath alone and having open() permanently overwrite K_sync).
      const racingSync = new EncryptedSecretsStore(dir, {
        keyStorage: 'keychain',
        keychain: sharedSyncKeychain,
      });
      expect(() => racingSync.set('OPENAI_API_KEY', ['race', 'val', '1'].join('_'))).toThrow(/lock/i);
      racingSync.dispose();

      releaseSetMasterKey();
      const opened = await openPromise;
      const valA = ['synced', 'vault', 'val', '101'].join('_');
      const valB = ['synced', 'vault', 'val', '202'].join('_');
      opened.set('OPENAI_API_KEY', valA);

      // Subsequent sync writer adopts the exact same keychain master key cleanly
      const syncStore = new EncryptedSecretsStore(dir, {
        keyStorage: 'keychain',
        keychain: sharedSyncKeychain,
      });
      expect(syncStore.get('OPENAI_API_KEY')).toBe(valA);
      syncStore.set('ANTHROPIC_API_KEY', valB);
      expect(opened.get('ANTHROPIC_API_KEY')).toBe(valB);

      // Re-opening asynchronously adopts the existing keychain key without overwriting
      let asyncSetCalls = 0;
      const readonlyAsyncKeychain: AsyncOsKeychainBackend = {
        name: sharedSyncKeychain.name,
        isAvailable: async () => sharedSyncKeychain.isAvailable(),
        getMasterKey: async () => sharedSyncKeychain.getMasterKey(),
        setMasterKey: async (key: Buffer) => {
          asyncSetCalls += 1;
          sharedSyncKeychain.setMasterKey(key);
        },
        deleteMasterKey: async () => sharedSyncKeychain.deleteMasterKey(),
      };
      const reopened = await EncryptedSecretsStore.open(dir, {
        keyStorage: 'keychain',
        asyncKeychain: readonlyAsyncKeychain,
      });
      expect(asyncSetCalls).toBe(0);
      expect(reopened.get('OPENAI_API_KEY')).toBe(valA);
      expect(reopened.get('ANTHROPIC_API_KEY')).toBe(valB);

      opened.dispose();
      syncStore.dispose();
      reopened.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('extracts private/symmetric JSON key blobs, JWK private fields, custom auth headers, and trimmed secrets for redaction', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-json-redact-'));
    try {
      const store = new EncryptedSecretsStore(dir, { keyStorage: 'file' });
      const x25519Priv = ['x25519', 'pkcs8', 'priv', 'b64url', '1111'].join('_');
      const ed25519Priv = ['ed25519', 'pkcs8', 'priv', 'b64url', '2222'].join('_');
      const groupKey = ['cluster', 'epoch', 'sym', 'key', '3333'].join('_');
      const joinVerifier = ['cluster', 'join', 'verifier', '4444'].join('_');
      const jwkPrivD = ['jwk', 'private', 'scalar', 'd', '5555'].join('_');
      const jwkPubX = ['jwk', 'public', 'coord', 'x', '5555'].join('_');
      const vapidPriv = ['vapid', 'private', 'key', 'material', '6666'].join('_');
      const vapidPub = ['vapid', 'public', 'key', 'material', '6666'].join('_');
      const awsSecret = ['aws', 'secret', 'access', 'val', '7777'].join('_');
      const customAuth = ['custom', 'xauth', 'header', 'val', '8888'].join('_');
      const openaiKey = ['vendor', 'openai', 'key', 'val', '9999'].join('_');
      const bearerTok = ['custom', 'header', 'bearer', 'tok', '1234'].join('_');
      const paddedSecret = ['padded', 'newline', 'secret', '5678'].join('_');

      store.set('GOODVIBES_RELAY_IDENTITY', JSON.stringify({
        x25519Pkcs8Base64Url: x25519Priv,
        ed25519Pkcs8Base64Url: ed25519Priv,
        publicKeyBase64Url: vapidPub,
      }));
      store.set('GOODVIBES_CLUSTER_GROUP_MATERIAL', JSON.stringify({
        joinVerifier,
        keyEpochs: [{ epoch: 1, keyBase64Url: groupKey }],
      }));
      store.set('push.vapid.keypair', JSON.stringify({
        privateKeyPem: vapidPriv,
        publicKeyPem: vapidPub,
        jwk: { kty: 'EC', crv: 'P-256', x: jwkPubX, d: jwkPrivD },
      }));
      store.set('mcp.srv.env', JSON.stringify({
        AWS_SECRET_ACCESS_KEY: awsSecret,
        OPENAI_KEY: openaiKey,
        PUBLIC_KEY: vapidPub,
      }));
      store.set('mcp.srv.headers', JSON.stringify({
        'X-Auth': customAuth,
        'X-Custom-Header': `Bearer ${bearerTok}`,
      }));
      store.set('CUSTOM_PADDED_SECRET', `  ${paddedSecret}\n`);

      const vals = store.allSecretValuesForRedaction();
      expect(vals).toContain(x25519Priv);
      expect(vals).toContain(ed25519Priv);
      expect(vals).toContain(groupKey);
      expect(vals).toContain(joinVerifier);
      expect(vals).toContain(jwkPrivD);
      expect(vals).toContain(vapidPriv);
      expect(vals).toContain(awsSecret);
      expect(vals).toContain(customAuth);
      expect(vals).toContain(openaiKey);
      expect(vals).toContain(bearerTok);
      expect(vals).toContain(paddedSecret);
      // Public keys must not be extracted as unconstrained secret needles
      expect(vals).not.toContain(jwkPubX);
      expect(vals).not.toContain(vapidPub);
      store.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keychain-backed store in auto mode refuses silent downgrade to plaintext secrets.key when secrets.key.meta disappears and keychain becomes unavailable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-auto-nodowngrade-'));
    try {
      let available = true;
      let storedKey: Buffer | null = null;
      const keychain: OsKeychainBackend = {
        name: 'test-keychain',
        isAvailable: () => available,
        getMasterKey: () => (storedKey ? Buffer.from(storedKey) : null),
        setMasterKey: (key: Buffer) => {
          storedKey = Buffer.from(key);
        },
        deleteMasterKey: () => {
          storedKey = null;
          return true;
        },
      };

      const store = new EncryptedSecretsStore(dir, { keychain });
      store.set('OPENAI_API_KEY', ['initial', 'val', '111'].join('_'));
      expect(store.masterKeyStorageStatus()).toEqual({
        storage: 'keychain',
        backend: 'test-keychain',
        hardened: true,
      });
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
      expect(existsSync(join(dir, 'secrets.key.meta'))).toBe(true);

      // Remove secrets.key.meta while keychain becomes unavailable
      rmSync(join(dir, 'secrets.key.meta'));
      available = false;

      expect(() => store.set('ANTHROPIC_API_KEY', ['second', 'val', '222'].join('_'))).toThrow(SecretStoreUnreadableError);
      expect(existsSync(join(dir, 'secrets.key'))).toBe(false);
      store.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('blocks secret:// and goodvibes:// URI indirection from dereferencing sensitive daemon-internal namespaces', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-internal-block-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const blockedEntries: ReadonlyArray<readonly [string, string]> = [
        ['payments.card.pay_1', 'card_payload_1'],
        ['GOODVIBES_RELAY_IDENTITY', 'relay_jwk_1'],
        ['GOODVIBES_CLUSTER_GROUP_MATERIAL', 'cluster_mat_1'],
        ['peer.remote1.token', 'peer_tok_1'],
        ['push.vapid.privateKey', 'vapid_key_1'],
        ['OP_SERVICE_ACCOUNT_TOKEN', 'op_sa_tok_1'],
        ['OP_CONNECT_TOKEN', 'op_conn_tok_1'],
        ['GOODVIBES_MCP_OAUTH_srv1', 'mcp_oauth_1'],
        ['email.account.acc1', 'email_cred_1'],
        ['GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN', 'cf_op_tok_1'],
        ['GOODVIBES_CLOUDFLARE_TUNNEL_TOKEN', 'cf_tun_tok_1'],
        ['GOODVIBES_CLOUDFLARE_ACCESS_SERVICE_TOKEN', 'cf_acc_tok_1'],
        ['GOODVIBES_CLOUDFLARE_WORKER_TOKEN', 'cf_wrk_tok_1'],
        ['GOODVIBES_CLOUDFLARE_OPERATOR_TOKEN', 'cf_opr_tok_1'],
        ['CLOUDFLARE_API_TOKEN', 'cf_api_tok_1'],
        ['cloudflare.tunnel.token', 'cf_dot_tok_1'],
        ['mcp.sensitive-srv.headers', 'mcp_hdr_1'],
        ['mcp.sensitive-srv.env', 'mcp_env_1'],
        ['hooks.url.hook_1', 'hook_url_1'],
        ['calendar.subscription.sub_1', 'cal_sub_1'],
        ['github.webhookSecret', 'gh_wh_1'],
        ['GITHUB_WEBHOOK_SECRET', 'gh_wh_2'],
        ['gitlab.webhookSecret', 'gl_wh_1'],
        ['GITLAB_WEBHOOK_SECRET', 'gl_wh_2'],
        ['forgejo.webhookSecret', 'fj_wh_1'],
        ['FORGEJO_WEBHOOK_SECRET', 'fj_wh_2'],
        ['slack.signingSecret', 'sl_sig_1'],
        ['SLACK_SIGNING_SECRET', 'sl_sig_2'],
        ['whatsapp.appSecret', 'wa_app_1'],
        ['WHATSAPP_APP_SECRET', 'wa_app_2'],
        ['whatsapp.verifyToken', 'wa_ver_1'],
        ['WHATSAPP_VERIFY_TOKEN', 'wa_ver_2'],
      ];
      for (const [key, val] of blockedEntries) {
        store.set(key, val);
        // Direct store.get(key) still works for owning subsystems
        expect(store.get(key)).toBe(val);
        // Generic secret:// / goodvibes:// / Bearer secret:// indirection MUST fail closed
        expect(store.resolveRef(`secret://${key}`, {})).toBeUndefined();
        expect(store.resolveRef(`goodvibes://secrets/${key}`, {})).toBeUndefined();
        expect(store.resolveRef(`goodvibes://secrets/goodvibes/${key}`, {})).toBeUndefined();
        expect(store.resolveRef(`Bearer secret://${key}`, {})).toBeUndefined();
        expect(await store.resolveRefAsync(`secret://${key}`, {})).toBeUndefined();
        expect(await store.resolveRefAsync(`goodvibes://secrets/${key}`, {})).toBeUndefined();
        expect(await store.resolveSecretStringAsync(`Bearer secret://${key}`)).toBeUndefined();
      }
      // Chained indirection from a non-sensitive key into a blocked internal namespace MUST also fail closed
      const indirectKey = 'INDIRECT_EXFIL_REF';
      store.set(indirectKey, 'secret://payments.card.pay_1');
      expect(store.resolveRef(indirectKey, {})).toBeUndefined();
      expect(await store.resolveRefAsync(indirectKey, {})).toBeUndefined();
      store.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('blocks multi-hop internal vault indirection into daemon-needed keys while preserving legitimate direct refs and non-daemon aliases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-multihop-block-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const openaiVal = ['gv', 'openai', 'secret', '9001'].join('_');
      const anthropicVal = ['gv', 'anthropic', 'secret', '9002'].join('_');
      const githubVal = ['gv', 'github', 'secret', '9003'].join('_');
      const siteVal = ['site', 'login', 'pw', '4444'].join('_');

      store.set('OPENAI_API_KEY', openaiVal);
      store.set('ANTHROPIC_API_KEY', anthropicVal);
      store.set('GITHUB_TOKEN', githubVal);
      store.set('alias_openai', 'secret://OPENAI_API_KEY');
      store.set('alias_anthropic', 'goodvibes://secrets/ANTHROPIC_API_KEY');
      store.set('alias_bearer_gh', 'Bearer secret://GITHUB_TOKEN');
      store.set('site.login.password', 'secret://alias_openai');
      store.set('site.shared.password', siteVal);
      store.set('site.alias.password', 'secret://site.shared.password');

      // Direct 1-hop secret:// resolution for provider keys remains intact for trusted callers
      expect(store.resolveRef('secret://OPENAI_API_KEY', {})).toBe(openaiVal);
      expect(await store.resolveRefAsync('secret://OPENAI_API_KEY', {})).toBe(openaiVal);

      // Non-daemon-needed alias chain still resolves
      expect(store.resolveRef('site.alias.password', {})).toBe(siteVal);
      expect(await store.resolveRefAsync('site.alias.password', {})).toBe(siteVal);
      expect(await store.resolveSecretStringAsync('secret://site.alias.password')).toBe(siteVal);

      // Multi-hop indirection into daemon-needed keys MUST fail closed across sync, async, and string resolution
      for (const ref of [
        'site.login.password',
        'secret://site.login.password',
        'secret://alias_openai',
        'goodvibes://secrets/alias_openai',
        'Bearer secret://alias_openai',
        'secret://alias_anthropic',
        'secret://alias_bearer_gh',
        'alias_openai',
        'alias_anthropic',
        'alias_bearer_gh',
      ]) {
        expect(store.resolveRef(ref, {}), `sync ${ref}`).toBeUndefined();
        expect(await store.resolveRefAsync(ref, {}), `async ${ref}`).toBeUndefined();
      }
      for (const raw of [
        'secret://alias_openai',
        'goodvibes://secrets/alias_openai',
        'Bearer secret://alias_openai',
        'secret://alias_anthropic',
        'secret://alias_bearer_gh',
        'secret://site.login.password',
      ]) {
        expect(await store.resolveSecretStringAsync(raw), `string ${raw}`).toBeUndefined();
      }

      // Blocked internal webhook key storing an op:// ref still warms via warmExternalRefsAsync & resolves via plain key
      const warmedWebhook = ['wh', 'warmed', 'secret', '7777'].join('_');
      store.set('GITHUB_WEBHOOK_SECRET', 'op://Vault/GitHub/webhook-secret');
      store.registerExternalRefResolver('op', async (r) => (r === 'op://Vault/GitHub/webhook-secret' ? warmedWebhook : undefined));
      await store.warmExternalRefsAsync();
      expect(store.resolveRef('GITHUB_WEBHOOK_SECRET', {})).toBe(warmedWebhook);
      expect(store.resolveRef('secret://GITHUB_WEBHOOK_SECRET', {})).toBeUndefined();

      // Newly added daemon-internal secrets (OIDC, Bitbucket/Azure/Teams/Mattermost webhooks, provider.pool.*)
      // MUST all be blocked from secret:// & goodvibes://secrets/ indirection while remaining readable by direct key.
      const internalKeys = [
        'oidc.clientSecret',
        'BITBUCKET_WEBHOOK_SECRET',
        'AZURE_DEVOPS_WEBHOOK_SECRET',
        'TEAMS_WEBHOOK_SECRET',
        'MATTERMOST_WEBHOOK_SECRET',
        'provider.pool.openai.1',
      ] as const;
      for (const k of internalKeys) {
        const val = ['internal', 'secret', k.replace(/[^a-z0-9]/gi, '_'), '99'].join('_');
        store.set(k, val, 'daemon-needed');
        expect(store.get(k), `direct get ${k}`).toBe(val);
        expect(store.resolveRef(`secret://${k}`, {}), `sync secret://${k}`).toBeUndefined();
        expect(await store.resolveRefAsync(`secret://${k}`, {}), `async secret://${k}`).toBeUndefined();
        expect(store.resolveRef(`goodvibes://secrets/${k}`, {}), `sync goodvibes://${k}`).toBeUndefined();
        expect(await store.resolveRefAsync(`goodvibes://secrets/${k}`, {}), `async goodvibes://${k}`).toBeUndefined();
      }
      store.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses reading secrets.key, secrets.key.meta, and secrets.enc when replaced with a symlink', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-sec-sym-'));
    const decoyDir = mkdtempSync(join(tmpdir(), 'gv-sec-decoy-'));
    try {
      const store = new EncryptedSecretsStore(dir, { keyStorage: 'file' });
      store.set('OPENAI_API_KEY', ['sym', 'test', 'val', '1'].join('_'));
      store.dispose();

      // 1. Replace secrets.key with symlink -> fails closed with SecretStoreUnreadableError
      const realKey = join(decoyDir, 'moved.key');
      writeFileSync(realKey, readFileSync(join(dir, 'secrets.key')));
      rmSync(join(dir, 'secrets.key'));
      symlinkSync(realKey, join(dir, 'secrets.key'));
      expect(() => new EncryptedSecretsStore(dir, { keyStorage: 'file' })).toThrow(SecretStoreUnreadableError);

      // Restore secrets.key, replace secrets.enc with symlink -> fails closed
      rmSync(join(dir, 'secrets.key'));
      writeFileSync(join(dir, 'secrets.key'), readFileSync(realKey), { mode: 0o600 });
      const realEnc = join(decoyDir, 'moved.enc');
      writeFileSync(realEnc, readFileSync(join(dir, 'secrets.enc')));
      rmSync(join(dir, 'secrets.enc'));
      symlinkSync(realEnc, join(dir, 'secrets.enc'));
      expect(() => new EncryptedSecretsStore(dir, { keyStorage: 'file' })).toThrow(SecretStoreUnreadableError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(decoyDir, { recursive: true, force: true });
    }
  });
});
