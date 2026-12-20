import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { BookmarkStore, sanitizeBookmarkUrl } from './index.ts';

describe('mod-bookmarks', () => {
  test('strips embedded URL credentials, blocks javascript: URLs, and searches bookmarks', () => {
    const db = new Database(':memory:');
    try {
      const store = new BookmarkStore(db);
      expect(() => store.save({ url: 'javascript:alert(1)', title: 'Bad' })).toThrow();
      const bm = store.save({ url: 'https://user:pass@example.com/docs', title: 'Bun SQLite Docs', tags: ['bun'] });
      expect(bm.url).not.toContain('pass');
      expect(store.search('sqlite').length).toBe(1);
      expect(store.delete(bm.id)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('H-8: scrubs nested URLs, encoded query values, %3B matrix params, and URL-borne secrets in bookmark titles/notes', () => {
    const db = new Database(':memory:');
    try {
      const store = new BookmarkStore(db);

      // 1. Nested URL with embedded user:pass in non-sensitive query param
      const nestedCredUrl = ['https://example.test/login?next=', 'https://', 'alice', ':', 'SuperSecretPass99', '@corp.example.test/path'].join('');
      const b1 = store.save({
        url: nestedCredUrl,
        title: 'SSO Login',
      });
      expect(b1.url).not.toContain('alice');
      expect(b1.url).not.toContain('SuperSecretPass99');
      expect(b1.url).toContain('corp.example.test');

      // 2. Percent-encoded nested URL carrying ?token=...#access_token=...
      const b2 = store.save({
        url: 'https://example.test/login?next=https%3A%2F%2Fcorp.example.test%2Fcb%3Ftoken%3DSYNTH_TOK_1%23access_token%3DSYNTH_TOK_2',
        title: 'OAuth Callback',
      });
      expect(b2.url).not.toContain('SYNTH_TOK_1');
      expect(b2.url).not.toContain('SYNTH_TOK_2');

      // 3. Percent-encoded Bearer token in non-sensitive query value
      const b3 = store.save({
        url: 'https://example.test/search?q=Bearer%20synth_bearer_secret_12345',
        title: 'Search Bearer',
      });
      expect(b3.url).not.toContain('synth_bearer_secret_12345');

      // 4. Inline password=val in non-sensitive query value
      const b4 = store.save({
        url: 'https://example.test/search?q=password=synth_hunter2_secret',
        title: 'Search Password',
      });
      expect(b4.url).not.toContain('synth_hunter2_secret');

      // 5. Percent-encoded %3B matrix parameter in pathname
      const b5 = store.save({
        url: 'https://example.test/a%3Bjsessionid=SYNTH_JSESS_99/view',
        title: 'Matrix Path',
      });
      expect(b5.url).not.toContain('SYNTH_JSESS_99');
      expect(b5.url).toBe('https://example.test/a/view');

      // 6. Parity: matrix-param nested URL, space-containing relative redirect, and URL-borne secrets in title & notes
      const nestedMatrix = sanitizeBookmarkUrl(
        'https://example.test/app;next=https%3A%2F%2Ftarget.example.test%2Fcb%3Fcode%3DSYNTH_MCODE%23mfrag/dashboard',
      );
      expect(nestedMatrix).not.toContain('SYNTH_MCODE');
      expect(nestedMatrix).not.toContain('mfrag');

      const spaceRel = sanitizeBookmarkUrl(
        'https://sso.example.test/login?next=%2FMy%20Docs%2Fcb%3Fcode%3DSYNTH_RCODE%26sid%3DSYNTH_RSID',
      );
      expect(spaceRel).not.toContain('SYNTH_RCODE');
      expect(spaceRel).not.toContain('SYNTH_RSID');

      const titleWithCreds = ['https://', 'alice', ':', 'synth_pw', '@app.example.test/oauth/callback?code=SYNTH_TITLE_CODE&state=st1#titlefrag'].join('');
      const b6 = store.save({
        url: 'https://app.example.test/oauth/callback?code=SYNTH_URL_CODE',
        title: titleWithCreds,
        notes: 'Check https://s3.amazonaws.com/b/doc.pdf?X-Amz-Signature=SYNTH_NOTE_SIG#notefrag',
      });
      expect(b6.title).toBe('https://app.example.test/oauth/callback');
      expect(b6.title).not.toContain('SYNTH_TITLE_CODE');
      expect(b6.title).not.toContain('titlefrag');
      expect(b6.notes).not.toContain('SYNTH_NOTE_SIG');
      expect(b6.notes).not.toContain('notefrag');

      // Verify persisted rows returned by list() and search() contain zero leaked secrets
      const persisted = JSON.stringify(store.list(50));
      for (const secret of [
        'SuperSecretPass99',
        'SYNTH_TOK_1',
        'SYNTH_TOK_2',
        'synth_bearer_secret_12345',
        'synth_hunter2_secret',
        'SYNTH_JSESS_99',
        'SYNTH_URL_CODE',
        'SYNTH_TITLE_CODE',
        'SYNTH_NOTE_SIG',
      ]) {
        expect(persisted).not.toContain(secret);
      }
    } finally {
      db.close();
    }
  });
});
