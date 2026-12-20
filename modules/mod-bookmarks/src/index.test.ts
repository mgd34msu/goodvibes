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

      // 7. Custom-scheme URLs, schemeless/protocol-relative Basic Auth, localhost/intranet callbacks,
      // matrix %23 fragment stripping, and linear-time performance on 16 KiB dot-run notes
      const b7 = store.save({
        url: 'https://example.test/app;v1%23/reset/opaque99887766',
        title: 'vscode://auth/callback?code=SYNTH_BM_VSC&state=SYNTH_BM_STATE#bmfrag',
        notes: [
          ['see //', 'admin', ':', 'synth_bm_pw1', '@internal.example.test/dash'].join(''),
          ['and ', 'user', ':', 'synth_bm_pw2', '@example.test/dashboard'].join(''),
          'cb localhost:3000/callback?code=SYNTH_BM_LOC&state=SYNTH_BM_LSTATE#lfrag',
          'intra intranet/auth?code=SYNTH_BM_INTRA&sid=SYNTH_BM_SID',
        ].join(' '),
      });
      expect(b7.url).toBe('https://example.test/app;v1');
      expect(b7.title).toBe('vscode://auth/callback');
      expect(b7.notes).toContain('//internal.example.test/dash');
      expect(b7.notes).toContain('example.test/dashboard');
      expect(b7.notes).toContain('localhost:3000/callback');
      expect(b7.notes).toContain('intranet/auth');
      for (const leaked of [
        'opaque99887766',
        'SYNTH_BM_VSC',
        'SYNTH_BM_STATE',
        'bmfrag',
        'synth_bm_pw1',
        'synth_bm_pw2',
        'SYNTH_BM_LOC',
        'SYNTH_BM_LSTATE',
        'lfrag',
        'SYNTH_BM_INTRA',
        'SYNTH_BM_SID',
      ]) {
        expect(JSON.stringify(b7)).not.toContain(leaked);
      }

      const nestedBasicUrl = sanitizeBookmarkUrl(
        ['https://example.test/?next=', 'user', ':', 'synth_bm_pw3', '@example.test/app'].join(''),
      );
      expect(nestedBasicUrl).not.toContain('synth_bm_pw3');

      const advNotes = `? ${'a.'.repeat(8190)}a`;
      const t0 = performance.now();
      const b8 = store.save({
        url: 'https://example.test/perf',
        title: 'Linear Time Check',
        notes: advNotes,
      });
      expect(performance.now() - t0).toBeLessThan(150);
      expect(b8.notes?.length).toBeGreaterThan(16_000);
    } finally {
      db.close();
    }
  });
});
