import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { BookmarkStore, createBookmarksModule } from './index.ts';

describe('mod-bookmarks', () => {
  test('keeps the whole link and gives it back whole; only tracking parts are taken out', async () => {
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
      expect((await store.page('pwd=S0m3Pa55w0rd', 50)).bookmarks.map((b) => b.url)).toEqual([links[0]!]);
      expect(store.save({ url: ' https://example.com/a?utm_source=mail&id=7&fbclid=Iw1#part ', title: 'Link' }).url)
        .toBe('https://example.com/a?id=7#part');

      const bm = store.save({ url: 'https://example.com/docs', title: 'Bun SQLite Docs', tags: ['bun'] });
      expect((await store.page('sqlite', 50)).total).toBe(1);
      expect(store.delete(bm.id)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('keeps titles and notes as they were typed', () => {
    const db = new Database(':memory:');
    try {
      const store = new BookmarkStore(db);
      for (const title of ['Top #10 keyboards', 'Why learn C#? 5 reasons', 'AT&T; what now?', 'Is a=b? #state']) {
        expect(store.save({ url: 'https://example.com/', title }).title).toBe(title);
      }
      const text = {
        title: 'https://app.example.test/oauth/callback?code=SYNTH_TITLE_CODE&state=st1#part',
        notes: 'Check https://s3.amazonaws.com/b/doc.pdf?X-Amz-Signature=SYNTH_NOTE_SIG#part',
      };
      expect(store.save({ url: 'https://example.com/', ...text })).toMatchObject(text);
    } finally {
      db.close();
    }
  });

  test('an agent gets a link whole and finds it by any part of it', async () => {
    const db = new Database(':memory:');
    const tools = new Map<string, (i: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; detail?: string | undefined }>>();
    const mod = createBookmarksModule(db);
    try {
      await mod.setup({
        registerRpc: () => {},
        registerTool: (spec) => {
          tools.set(spec.name, async (i, ctx) => spec.execute(i as never, ctx as never) as Promise<{ output: string; detail?: string | undefined }>);
        },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });
      const link = 'https://us02web.zoom.us/j/123456?pwd=S0m3Pa55w0rd.1&lang=en#k9QzR7tLw2XvB5nYp8Ha3S';
      const saved = await tools.get('bookmarks_save')!({ url: link, title: 'Standup' });
      expect(saved.output).toEndWith(`Standup (${link})`);
      for (const query of ['', 'zoom standup', 'pwd=S0', 'zoom S0m3Pa55', 'k9QzR']) {
        expect((await tools.get('bookmarks_search')!({ query })).output).toContain(`] Standup: ${link}`);
      }
      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('verifies sessionId on save, delete, list and search', async () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
    db.query('INSERT INTO sessions (id, status) VALUES (?, ?)').run('sess-clean', 'active');
    db.query('INSERT INTO sessions (id, status) VALUES (?, ?)').run('sess-other', 'active');
    db.query('INSERT INTO sessions (id, status) VALUES (?, ?)').run('sess-closed', 'closed');

    let callerSessionId: string | undefined;
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    const tools = new Map<string, { activityLabel?: (i: unknown) => string; execute: (i: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }> }>();

    const mod = createBookmarksModule(db, {
      isKnownSession: (sid) => sid === 'sess-clean' || sid === 'sess-other',
      resolveCallerSessionId: () => callerSessionId,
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
        ).rejects.toThrow(/closed or no longer exists/);
      }

      // Caller session mismatch MUST be refused
      callerSessionId = 'sess-other';
      await expect(
        rpcs.get('bookmarks.save')!({
          url: 'https://example.test/doc',
          title: 'Ref',
          sessionId: 'sess-clean',
        }),
      ).rejects.toThrow(/only act in its own name/);

      // Verified clean session succeeds
      callerSessionId = undefined;
      const saved = (await rpcs.get('bookmarks.save')!({
        url: 'https://example.test/hook?ref=ok',
        title: 'Internal hook',
        sessionId: 'sess-clean',
      })) as { id: string };
      const searchTool = tools.get('bookmarks_search')!;

      // Delete with fabricated sessionId MUST be refused
      await expect(
        rpcs.get('bookmarks.delete')!({ id: saved.id, sessionId: 'fabricated-clean' }),
      ).rejects.toThrow(/closed or no longer exists/);

      // H6: bookmarks.list, bookmarks.search, and bookmarks_search tool MUST refuse unknown/closed sessionIds
      for (const badSid of ['fabricated-clean', 'sess-closed']) {
        await expect(rpcs.get('bookmarks.list')!({ sessionId: badSid })).rejects.toThrow(/closed or no longer exists/);
        await expect(rpcs.get('bookmarks.search')!({ query: 'hook', sessionId: badSid })).rejects.toThrow(/closed or no longer exists/);
        const toolRes = await searchTool.execute({ query: 'hook' }, { sessionId: badSid });
        expect(toolRes.isError).toBe(true);
        expect(toolRes.output).toMatch(/closed or no longer exists/);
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
