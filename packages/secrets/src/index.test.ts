import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EncryptedSecretsStore } from './index.ts';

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
});
