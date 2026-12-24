import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { BookmarkStore, createBookmarksModule } from './index.ts';

describe('mod-bookmarks', () => {
  test('keeps the whole link and gives it back whole; only tracking parts are taken out', () => {
    const db = new Database(':memory:');
    try {
      const store = new BookmarkStore(db);
      expect(() => store.save({ url: 'javascript:alert(1)', title: 'Bad' })).toThrow();
      const links = [
        'https://us02web.zoom.us/j/123456?pwd=S0m3Pa55w0rd.1',
        'https://mega.example.com/file/aBcD1234#k9QzR7tLw2XvB5nYp8Ha3S',
        'https://app.example.com/#/projects/42?tab=open&token=abc',
        ['https://', 'user', ':', 'pass', '@router.example.com/admin'].join(''),
        'https://bücher.example/a b?q=ü',
      ];
      for (const url of links) expect(store.save({ url, title: 'Link' }).url).toBe(url);
      expect(store.list().map((b) => b.url).reverse()).toEqual(links);
      expect(store.search('pwd=S0m3Pa55w0rd').map((b) => b.url)).toEqual([links[0]!]);
      expect(store.save({ url: ' https://example.com/a?utm_source=mail&id=7&fbclid=Iw1#part ', title: 'Link' }).url)
        .toBe('https://example.com/a?id=7#part');

      const bm = store.save({ url: 'https://example.com/docs', title: 'Bun SQLite Docs', tags: ['bun'] });
      expect(store.search('sqlite').length).toBe(1);
      expect(store.delete(bm.id)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('keeps a title as it was typed and takes sign-in data out of titles, notes and tags', () => {
    const db = new Database(':memory:');
    try {
      const store = new BookmarkStore(db);
      for (const title of ['Top #10 keyboards', 'Why learn C#? 5 reasons', 'AT&T; what now?', 'Is a=b? #state']) {
        expect(store.save({ url: 'https://example.com/', title }).title).toBe(title);
      }
      const passOnly = [':', 'SuperSecretPat99', '@'].join('');
      const saved = store.save({
        url: 'https://example.com/',
        title: 'https://app.example.test/oauth/callback?code=SYNTH_TITLE_CODE&state=st1#part',
        notes: 'Check https://s3.amazonaws.com/b/doc.pdf?X-Amz-Signature=SYNTH_NOTE_SIG#part',
        tags: [`${passOnly}dev.example.com/org`],
      });
      expect(saved.title).toBe('https://app.example.test/oauth/callback#part');
      expect(saved.notes).toBe('Check https://s3.amazonaws.com/b/doc.pdf#part');
      expect(saved.tags.join(' ')).not.toContain('supersecretpat99');
    } finally {
      db.close();
    }
  });

  test('an agent never gets the sign-in data of a link, neither by saving nor by searching for it', async () => {
    const db = new Database(':memory:');
    const opaqueSecret = ['corp', 'opaque', 'vault', ['98765', '43210'].join('')].join('_');
    const tools = new Map<string, (i: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; detail?: string | undefined }>>();
    const mod = createBookmarksModule(db, { getExtraSecrets: () => [opaqueSecret] });
    try {
      await mod.setup({
        registerRpc: () => {},
        registerTool: (spec) => {
          tools.set(spec.name, async (i, ctx) => spec.execute(i as never, ctx as never) as Promise<{ output: string; detail?: string | undefined }>);
        },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });
      const saved = await tools.get('bookmarks_save')!({ url: 'https://us02web.zoom.us/j/123456?pwd=S0m3Pa55w0rd.1&lang=en', title: 'Standup' });
      expect(saved.output).toEndWith('Standup (https://us02web.zoom.us/j/123456?lang=en)');
      new BookmarkStore(db).save({ url: `https://hooks.example.test/${opaqueSecret}#k9QzR7tLw2XvB5nYp8Ha3S`, title: 'Hook' });
      // Imported bookmarks were written without this module
      db.query("INSERT INTO mod_bookmarks (id, url, title, tags_json, created_at) VALUES ('old', 'https://old.example.test/', 'See https://old.example.test/?token=SYNTH_OLD', '[]', 1)").run();

      const search = async (query: string): Promise<string> => (await tools.get('bookmarks_search')!({ query })).output;
      const everything = await search('');
      expect(everything).toContain('- Standup: https://us02web.zoom.us/j/123456?lang=en');
      for (const secret of ['S0m3Pa55w0rd', opaqueSecret, 'k9QzR7tLw2XvB5nYp8Ha3S', 'SYNTH_OLD']) expect(everything).not.toContain(secret);
      expect(await search('zoom standup')).toContain('Standup');
      for (const guess of ['pwd=S0', 'zoom S0m3Pa55', opaqueSecret.slice(0, 8), 'k9QzR', 'SYNTH_OLD']) expect(await search(guess)).toBe('(no bookmarks)');
      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('verifies sessionId and scrubs vault getExtraSecrets from titles, notes, tags and tool labels', async () => {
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
        url: 'https://example.test/hook?ref=ok',
        title: `Internal hook ${opaqueSecret}`,
        notes: `Use ${opaqueSecret} in staging`,
        tags: [`tag-${opaqueSecret}`],
        sessionId: 'sess-clean',
      })) as { id: string; url: string; title: string; notes?: string; tags: string[] };

      // Opaque vault secret MUST be redacted across title, notes, tags, SQLite, and tool activity labels
      expect(JSON.stringify(saved)).not.toContain(opaqueSecret);
      const rawRow = db.query<{ title: string; notes: string; tags_json: string }, [string]>(
        'SELECT title, notes, tags_json FROM mod_bookmarks WHERE id = ?',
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

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
