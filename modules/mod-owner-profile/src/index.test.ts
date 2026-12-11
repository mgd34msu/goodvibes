import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { OwnerProfileStore } from './index.ts';

describe('mod-owner-profile', () => {
  test('stores owner identity locally and anonymizes it in export-tier text', () => {
    const db = new Database(':memory:');
    try {
      const store = new OwnerProfileStore(db);
      store.update({ displayName: 'Alice Example', email: 'alice@example.com', aliases: ['alice-dev'] });
      const anonymized = store.anonymizeForExport('Contact Alice Example at alice@example.com or alice-dev');
      expect(anonymized).not.toContain('Alice Example');
      expect(anonymized).not.toContain('alice@example.com');
      expect(anonymized).not.toContain('alice-dev');
      expect(anonymized).toContain('[REDACTED_PROFILE]');
    } finally {
      db.close();
    }
  });
});
