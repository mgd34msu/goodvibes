import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { BookmarkStore, createBookmarksModule, sanitizeBookmarkUrl } from './index.ts';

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

  test('keeps every part of a link that is not tracking or sign-in data, and every title as it was typed', () => {
    for (const url of [
      'https://docs.example.com/guide#installation',
      'https://app.example.com/#/projects/42?tab=open&state=closed',
      'https://shop.example.com/search?keyword=lamp&author=Smith&zipcode=10001&page=2',
      'https://example.com/list?state=closed&code=1234&session=keynote&key=lamp&ids[]=1&flag&q=a%20b+c&t=1:30',
      'https://example.com/tagged/c%23/page;v=2?q=C%23+templates#:~:text=first%20words',
      'https://files.example.com/s/a1b2?rlkey=x9k2&resourcekey=0-ab&dl=0',
      'https://example.com/open?url=https%3A%2F%2Fexample.org%2Fa%3Fb%3D1%23top',
    ]) {
      expect(sanitizeBookmarkUrl(url)).toBe(url);
    }
    expect(sanitizeBookmarkUrl('https://example.com/a?utm_source=mail&id=7&fbclid=Iw1&gclid=2#part')).toBe('https://example.com/a?id=7#part');
    expect(sanitizeBookmarkUrl('https://example.com/?utm_medium=x')).toBe('https://example.com/');

    const db = new Database(':memory:');
    try {
      const store = new BookmarkStore(db);
      for (const title of ['Top #10 keyboards', 'Why learn C#? 5 reasons', 'AT&T; what now?', 'Is a=b? #state', 'docs.example.com/guide#keys']) {
        expect(store.save({ url: 'https://example.com/', title }).title).toBe(title);
      }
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
      expect(nestedMatrix).toBe('https://example.test/app;next=https%3A%2F%2Ftarget.example.test%2Fcb%23mfrag/dashboard');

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
      expect(b6.title).toBe('https://app.example.test/oauth/callback#titlefrag');
      expect(b6.notes).toBe('Check https://s3.amazonaws.com/b/doc.pdf#notefrag');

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
      // an encoded # inside a path, and linear-time performance on 16 KiB dot-run notes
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
      expect(b7.url).toBe('https://example.test/app;v1%23/reset/opaque99887766');
      expect(b7.title).toBe('vscode://auth/callback#bmfrag');
      expect(b7.notes).toContain('//internal.example.test/dash');
      expect(b7.notes).toContain('example.test/dashboard');
      expect(b7.notes).toContain('localhost:3000/callback#lfrag');
      expect(b7.notes).toContain('intranet/auth');
      for (const leaked of [
        'SYNTH_BM_VSC',
        'SYNTH_BM_STATE',
        'synth_bm_pw1',
        'synth_bm_pw2',
        'SYNTH_BM_LOC',
        'SYNTH_BM_LSTATE',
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

  test('verifies sessionId, scrubs vault getExtraSecrets across store & tool labels, and closes encoded-#, double-encoded matrix, path-embedded URL, space-query, and IPv6 scrubber bypasses', async () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
    db.query('INSERT INTO sessions (id, status) VALUES (?, ?)').run('sess-clean', 'active');
    db.query('INSERT INTO sessions (id, status) VALUES (?, ?)').run('sess-other', 'active');
    db.query('INSERT INTO sessions (id, status) VALUES (?, ?)').run('sess-closed', 'closed');

    const opaqueSecret = ['corp', 'opaque', 'vault', ['98765', '43210'].join('')].join('_');
    let callerSessionId: string | undefined;
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    const tools = new Map<string, { activityLabel?: (i: unknown) => string; execute: (i: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }> }>();

    const mod = createBookmarksModule(db, {
      isKnownSession: (sid) => sid === 'sess-clean' || sid === 'sess-other',
      resolveCallerSessionId: () => callerSessionId,
      getExtraSecrets: () => [opaqueSecret],
    });

    try {
      await mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        registerTool: (spec) => {
          tools.set(spec.name, spec as unknown as { activityLabel?: (i: unknown) => string; execute: (i: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }> });
        },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      // Fabricated and closed sessionIds MUST be refused
      for (const sessionId of ['fabricated-clean', 'sess-closed']) {
        await expect(
          rpcs.get('bookmarks.save')!({ url: 'https://example.test/doc', title: 'Ref', sessionId }),
        ).rejects.toThrow(/unknown or closed sessionId/i);
      }

      // Caller session mismatch MUST be refused
      callerSessionId = 'sess-other';
      await expect(
        rpcs.get('bookmarks.save')!({
          url: 'https://example.test/doc',
          title: 'Ref',
          sessionId: 'sess-clean',
        }),
      ).rejects.toThrow(/does not match caller session/i);

      // Verified clean session succeeds
      callerSessionId = undefined;
      const saved = (await rpcs.get('bookmarks.save')!({
        url: `https://example.test/hook/${opaqueSecret}?ref=ok`,
        title: `Internal hook ${opaqueSecret}`,
        notes: `Use ${opaqueSecret} in staging`,
        tags: [`tag-${opaqueSecret}`],
        sessionId: 'sess-clean',
      })) as { id: string; url: string; title: string; notes?: string; tags: string[] };

      // Opaque vault secret MUST be redacted across url, title, notes, tags, SQLite, and tool activity labels
      expect(JSON.stringify(saved)).not.toContain(opaqueSecret);
      const rawRow = db.query<{ url: string; title: string; notes: string; tags_json: string }, [string]>(
        'SELECT url, title, notes, tags_json FROM mod_bookmarks WHERE id = ?',
      ).get(saved.id);
      expect(JSON.stringify(rawRow)).not.toContain(opaqueSecret);

      const searchTool = tools.get('bookmarks_search')!;
      const searchLabel = searchTool.activityLabel?.({ query: `?code=SYNTH_QUERY_CODE&session=SYNTH_SESS ${opaqueSecret}` }) ?? '';
      expect(searchLabel).not.toContain('SYNTH_QUERY_CODE');
      expect(searchLabel).not.toContain('SYNTH_SESS');
      expect(searchLabel).not.toContain(opaqueSecret);

      const saveTool = tools.get('bookmarks_save')!;
      const saveLabel = saveTool.activityLabel?.({ title: `Save ${opaqueSecret} ?code=SYNTH_SAVE_CODE&state=st1` }) ?? '';
      expect(saveLabel).not.toContain(opaqueSecret);
      expect(saveLabel).not.toContain('SYNTH_SAVE_CODE');

      // Delete with fabricated sessionId MUST be refused
      await expect(
        rpcs.get('bookmarks.delete')!({ id: saved.id, sessionId: 'fabricated-clean' }),
      ).rejects.toThrow(/unknown or closed sessionId/i);

      // H6: bookmarks.list, bookmarks.search, and bookmarks_search tool MUST refuse unknown/closed sessionIds
      for (const badSid of ['fabricated-clean', 'sess-closed']) {
        await expect(rpcs.get('bookmarks.list')!({ sessionId: badSid })).rejects.toThrow(/unknown or closed sessionId/i);
        await expect(rpcs.get('bookmarks.search')!({ query: 'hook', sessionId: badSid })).rejects.toThrow(/unknown or closed sessionId/i);
        const toolRes = await searchTool.execute({ query: 'hook' }, { sessionId: badSid });
        expect(toolRes.isError).toBe(true);
        expect(toolRes.output).toMatch(/unknown or closed/i);
      }

      // Verified clean session reads succeed
      const listed = (await rpcs.get('bookmarks.list')!({ sessionId: 'sess-clean' })) as { bookmarks: unknown[] };
      expect(listed.bookmarks.length).toBe(1);
      const searched = (await rpcs.get('bookmarks.search')!({ query: 'hook', sessionId: 'sess-clean' })) as { bookmarks: unknown[] };
      expect(searched.bookmarks.length).toBe(1);

      // URL & text scrubber parity vectors
      const cardSpaced = ['4111', '1111', '1111', '1111'].join('%20');
      const vectors: ReadonlyArray<readonly [string, readonly string[]]> = [
        ['https://example.test/auth/api_key%3Dsupersecret12345%23section', ['supersecret12345']],
        ['https://example.test/auth/Bearer%20secret_bearer_token_9999%23top', ['secret_bearer_token_9999']],
        [`https://example.test/pay/${cardSpaced}%23receipt`, ['4111']],
        ['https://example.test/app/items%253bjsessionid%253DSECRET_SESSION_999', ['SECRET_SESSION_999']],
        ['https://example.test/app/callback%253bcode%253DOAUTH_CODE_12345', ['OAUTH_CODE_12345']],
        [['https://proxy.example.test/fetch/custom://', 'admin', ':', 'synth_bm_p1', '@internal.corp/cb'].join(''), ['synth_bm_p1']],
        [['https://proxy.example.test/fetch/https://', 'admin', ':', 'synth_bm_p2', '%40internal.corp/cb'].join(''), ['synth_bm_p2']],
        [['https://proxy.example.test/fetch/custom://', 'admin', '%3A', 'synth_bm_p3', '%40internal.corp/cb'].join(''), ['synth_bm_p3']],
        [['https://proxy.example.test/connect/', 'admin', ':', 'synth_bm_p4', '@internal.corp'].join(''), ['synth_bm_p4']],
        [['https://proxy.example.test/connect/', 'admin', ':', 'synth_bm_p5', '@[::1]:8080'].join(''), ['synth_bm_p5']],
        ['https://example.test/search?next=my+login%3Fcode%3DOAUTH_SECRET', ['OAUTH_SECRET']],
        ['https://example.test/search?q=hello+world%26sig%3Ddeadbeef1234', ['deadbeef1234']],
        ['https://example.test/search?q=my+page%23access_token%3DSECRET_FRAG', ['SECRET_FRAG']],
        ['https://app.example.test/#access_token=SYNTH_TOK_3&expires_in=3600', ['SYNTH_TOK_3']],
        ['https://app.example.test/#/callback?code=SYNTH_CODE_4&state=SYNTH_STATE_4', ['SYNTH_CODE_4', 'SYNTH_STATE_4']],
        ['https://app.example.test/?code=SYNTH_CODE_5&state=SYNTH_STATE_5', ['SYNTH_CODE_5', 'SYNTH_STATE_5']],
        ['https://app.example.test/start?sid=a1b2c3d4e5f6a7b8c9d0', ['a1b2c3d4e5f6a7b8c9d0']],
        ['https://router.example.test/?user=admin&pass=SYNTH_PW_7&pin=48291', ['SYNTH_PW_7', '48291']],
        ['https://app.example.test/tagged/c%23access_token=SYNTH_TOK_6/list', ['SYNTH_TOK_6']],
      ];
      for (const [rawUrl, forbidden] of vectors) {
        const clean = sanitizeBookmarkUrl(rawUrl, [opaqueSecret]);
        for (const f of forbidden) {
          expect(clean).not.toContain(f);
        }
      }

      // Benign email path segment & plain query stay intact, and redacted query markers stay literal
      expect(sanitizeBookmarkUrl('https://example.test/users/alice@example.test')).toBe('https://example.test/users/alice@example.test');
      expect(sanitizeBookmarkUrl('https://example.test/search?q=issue+%2342')).toBe('https://example.test/search?q=issue+%2342');
      const synthApiKey = ['sk', 'proj', 'AbCdEf1234567890GhIjKlMnOp'].join('-');
      expect(sanitizeBookmarkUrl(`https://docs.example.test/search?q=${synthApiKey}&page=2`)).toBe(
        'https://docs.example.test/search?q=[REDACTED_API_KEY]&page=2',
      );

      // Schemeless IPv6 authority in bookmark title is scrubbed
      const ipv6Bm = (await rpcs.get('bookmarks.save')!({
        url: 'https://example.test/ipv6',
        title: ['admin', ':', 'synth_ipv6_pw', '@[::1]:8080/cb?code=SYNTH_IPV6_CODE#access_token=xyz'].join(''),
        sessionId: 'sess-clean',
      })) as { title: string };
      expect(ipv6Bm.title).toBe('[::1]:8080/cb');
      expect(ipv6Bm.title).not.toContain('synth_ipv6_pw');
      expect(ipv6Bm.title).not.toContain('SYNTH_IPV6_CODE');

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('H4 & H5: fails closed on depth-3 custom-scheme encoded-@ hosts and depth-4 space-prefixed / tolerant query payloads', () => {
    const wrapNested = (leaf: string, hops: number): string => {
      let cur = leaf;
      for (let i = hops; i >= 1; i -= 1) {
        cur = `https://hop${i}.example.test/?next=${encodeURIComponent(cur)}`;
      }
      return cur;
    };

    // H4: outer URL (depth 0) + 3 nested URLs (depth 1, 2, 3) => leaf evaluated at depth === MAX_NESTED_URL_DEPTH - 1 (3)
    const h4Direct = ['myapp://', 'alice', '%3A', 'SuperSecretPass99', '%40example.com/ok'].join('');
    const h4Double = ['myapp://', 'alice', '%253A', 'SuperSecretPass99', '%2540example.com/ok'].join('');
    for (const payload of [h4Direct, `open ${h4Direct}`, h4Double]) {
      const clean = sanitizeBookmarkUrl(wrapNested(payload, 4));
      expect(clean).not.toContain('SuperSecretPass99');
      expect(clean).not.toContain('alice');
      expect(clean).toContain('REDACTED_NESTED_URL');
    }
    // Shallower custom-scheme encoded-@ (depth 2) still strips credentials while preserving host/path
    const shallow = sanitizeBookmarkUrl(wrapNested(h4Direct, 3));
    expect(shallow).not.toContain('SuperSecretPass99');
    expect(shallow).not.toContain('alice');
    expect(shallow).toContain('example.com');

    // H5: outer URL (depth 0) + 4 nested URLs (depth 1..4) => leaf evaluated at depth === MAX_NESTED_URL_DEPTH (4)
    const credsTarget = ['user', ':', 'supersecretpass', '@internal.example/p'].join('');
    const h5Vectors: ReadonlyArray<readonly [string, readonly string[]]> = [
      [`note ?safe=${credsTarget}`, ['supersecretpass', 'internal.example']],
      [`note ;safe=${credsTarget}`, ['supersecretpass', 'internal.example']],
      [`note &safe=${credsTarget}`, ['supersecretpass', 'internal.example']],
      ['note ?safe=host.example/cb?code=oauth_code_12345', ['oauth_code_12345']],
      [`safe=${credsTarget} trailing`, ['supersecretpass', 'internal.example']],
    ];
    for (const [leaf, forbidden] of h5Vectors) {
      const clean = sanitizeBookmarkUrl(wrapNested(leaf, 5));
      for (const secret of forbidden) {
        expect(clean).not.toContain(secret);
      }
      expect(clean).toContain('REDACTED_NESTED_URL');
    }
  });

  test('strips password-only Basic Auth (:password@host) and WHATWG single-slash / mixed-slash special-scheme credentials across url, title, notes, and tags', () => {
    const db = new Database(':memory:');
    try {
      const store = new BookmarkStore(db);
      const pw = 'SuperSecretPat99';
      const userPass = ['alice', ':', pw, '@'].join('');
      const passOnly = [':', pw, '@'].join('');

      const vectors: ReadonlyArray<string> = [
        `${passOnly}dev.azure.com/org/proj`,
        `${passOnly}redis.internal:6379`,
        `http:/${userPass}example.test/p?token=tok_secret`,
        `https:/${userPass}example.test/p?token=tok_secret`,
        `https:\\/${userPass}example.test/p`,
        `https:/\\${userPass}example.test/p`,
        `https:\\${userPass}example.test/p`,
        `https:\\\\${passOnly}example.test/p`,
        `https:${userPass}example.test/p`,
        `http:${passOnly}example.test/p`,
        `ftp:/${userPass}ftp.example.test/file`,
        `ftp:\\/${passOnly}ftp.example.test/file`,
        `ws:/${userPass}ws.example.test/sock`,
        `wss:/\\${passOnly}ws.example.test/sock`,
      ];

      for (const vec of vectors) {
        // 1. Nested query param value
        const viaQuery = sanitizeBookmarkUrl(`https://outer.example.test/go?next=${encodeURIComponent(vec)}`);
        expect(viaQuery).not.toContain(pw);
        expect(viaQuery).not.toContain('tok_secret');

        // 2. Nested path segment
        const viaPath = sanitizeBookmarkUrl(`https://outer.example.test/go/${encodeURIComponent(vec)}/done`);
        expect(viaPath).not.toContain(pw);
        expect(viaPath).not.toContain('tok_secret');

        // 3. Bookmark title, notes, and tags
        const saved = store.save({
          url: 'https://outer.example.test/ref',
          title: `Ref ${vec}`,
          notes: `Direct link (${vec}) and inline`,
          tags: [vec],
        });
        expect(saved.title).not.toContain(pw);
        expect(saved.notes ?? '').not.toContain(pw);
        expect(saved.tags.join(' ')).not.toContain(pw);
      }

      // Raw unencoded path segment with single-slash / password-only URL
      expect(sanitizeBookmarkUrl(`https://outer.example.test/go/https:/${userPass}evil.test/p`)).not.toContain(pw);
      expect(sanitizeBookmarkUrl(`https://outer.example.test/go/${passOnly}dev.azure.com/org`)).not.toContain(pw);

      // Plain email addresses and non-URL colon text are preserved intact
      const clean = store.save({
        url: 'https://outer.example.test/contact',
        title: 'Contact alice@example.com — https: enabled',
        notes: 'Reach support@example.com for help',
      });
      expect(clean.title).toBe('Contact alice@example.com — https: enabled');
      expect(clean.notes).toBe('Reach support@example.com for help');
    } finally {
      db.close();
    }
  });
});
