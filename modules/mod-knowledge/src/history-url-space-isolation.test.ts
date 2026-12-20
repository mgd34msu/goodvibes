import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  createKnowledgeModule,
  KnowledgeGraphStore,
  readBrowserProfileEntries,
  sanitizeHistoryTitle,
  sanitizeHistoryUrl,
} from './index.ts';
import { isUntrustedKnowledgeSpace } from './turn-injection.ts';

describe('mod-knowledge URL/title history scrubbing and untrusted bare-space isolation', () => {
  test('M-3: sanitizeHistoryUrl scrubs nested matrix URLs, space-containing relative redirects, tolerant query pairs, and space-containing embedded URLs', () => {
    // 1. Matrix param wrapping a nested URL with sensitive query + fragment
    const m1 = sanitizeHistoryUrl(
      'https://example.test/app;next=https%3A%2F%2Ftarget.example.test%2Fcb%3Fcode%3DSUPER_CODE%23frag_secret/dashboard',
    );
    expect(m1).not.toBeNull();
    expect(m1!.url).not.toContain('SUPER_CODE');
    expect(m1!.url).not.toContain('frag_secret');
    expect(m1!.url).toContain('/dashboard');

    // 2. Root-relative redirect containing %20 spaces
    const m2 = sanitizeHistoryUrl(
      'https://sso.example.test/login?next=%2FMy%20Docs%2Fcb%3Fcode%3DSUPER_CODE%26sid%3DSECRET_SID%26tab%3Dinfo',
    );
    expect(m2).not.toBeNull();
    expect(m2!.url).not.toContain('SUPER_CODE');
    expect(m2!.url).not.toContain('SECRET_SID');
    expect(m2!.url).toContain('tab');

    // 3. Tolerant query pairs where outer key is non-sensitive but wraps nested URL with sensitive param
    const m3 = sanitizeHistoryUrl(
      'https://example.test/app?params=foo%3D1%26next%3D%2Fcb%3Fcode%3DSUPER_CODE%26view%3Dok',
    );
    expect(m3).not.toBeNull();
    expect(m3!.url).not.toContain('SUPER_CODE');
    expect(m3!.url).toContain('foo');

    // 4. Embedded URL with decoded spaces in query value followed by sensitive param
    const m4 = sanitizeHistoryUrl(
      'https://example.test/share?msg=Open+https%3A%2F%2Fapp.example.test%2Fcb%3Fname%3DJohn+Doe%26code%3DSUPER_CODE',
    );
    expect(m4).not.toBeNull();
    expect(m4!.url).not.toContain('SUPER_CODE');
    expect(m4!.url).toContain('John');

    // 5. Parity: percent-encoded %3B matrix param and nested URL in path segment
    const m5 = sanitizeHistoryUrl('https://example.test/a%3Bjsessionid=SYNTH_MATRIX_SECRET/view');
    expect(m5).not.toBeNull();
    expect(m5!.url).toBe('https://example.test/a/view');

    const m6 = sanitizeHistoryUrl(
      'https://proxy.example.test/go/https%3A%2F%2Fapp.example.test%2Fcb%3Fcode%3DSYNTH_PATH_CODE',
    );
    expect(m6).not.toBeNull();
    expect(m6!.url).not.toContain('SYNTH_PATH_CODE');
  });

  test('H-5: readBrowserProfileEntries and ingestBrowserEntries scrub URL-borne secrets from titles across all 6 readers', () => {
    const rawTitleWithCreds = ['https://', 'alice', ':', 'synth_pw', '@app.example.test/oauth/callback?code=SECRET_OAUTH_CODE&state=csrf123#fragsecret'].join('');
    const cleanTitle = sanitizeHistoryTitle(
      rawTitleWithCreds,
      'app.example.test',
    );
    expect(cleanTitle).toBe('https://app.example.test/oauth/callback');
    expect(cleanTitle).not.toContain('SECRET_OAUTH_CODE');
    expect(cleanTitle).not.toContain('csrf123');
    expect(cleanTitle).not.toContain('fragsecret');
    expect(cleanTitle).not.toContain('alice');

    const dir = mkdtempSync(join(tmpdir(), 'gv-know-h5-'));
    const db = new Database(':memory:');
    try {
      const chromeTs = (Date.now() + 11_644_473_600_000) * 1000;

      // 1 & 2: Chromium history + Chromium bookmarks
      const cHist = join(dir, 'History');
      const cdb = new Database(cHist);
      cdb.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);');
      cdb.query('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, 2, ?)').run(
        'https://app.example.test/cb?code=SYNTH_CH_URL',
        'https://app.example.test/cb?code=SYNTH_CH_TITLE&state=st1#cfrag',
        chromeTs,
      );
      cdb.close();

      const cBm = join(dir, 'Bookmarks');
      writeFileSync(cBm, JSON.stringify({
        roots: {
          bookmark_bar: {
            type: 'folder',
            children: [{
              type: 'url',
              name: 'https://s3.amazonaws.com/b/r.pdf?X-Amz-Signature=SYNTH_CBM_SIG',
              url: 'https://s3.amazonaws.com/b/r.pdf?X-Amz-Signature=SYNTH_CBM_URL',
              date_added: String(chromeTs),
            }],
          },
        },
      }));

      // 3 & 4: Firefox history + Firefox bookmarks
      const ffHist = join(dir, 'places.sqlite');
      const fdb = new Database(ffHist);
      fdb.exec(`
        CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER, hidden INTEGER);
        CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, title TEXT, dateAdded INTEGER);
      `);
      const ffTs = Date.now() * 1000;
      fdb.query('INSERT INTO moz_places (id, url, title, visit_count, last_visit_date, hidden) VALUES (1, ?, ?, 1, ?, 0)').run(
        'https://example.test/magic?sid=SYNTH_FF_URL',
        'https://example.test/magic?sid=SYNTH_FF_TITLE&otp=849201&key=SYNTH_FF_KEY#fffrag',
        ffTs,
      );
      fdb.query('INSERT INTO moz_bookmarks (id, type, fk, title, dateAdded) VALUES (1, 1, 1, ?, ?)').run(
        'https://example.test/magic-bm?code=SYNTH_FFBM_TITLE#ffbmfrag',
        ffTs,
      );
      fdb.close();

      // 5 & 6: Safari history + Safari XML bookmarks
      const sHist = join(dir, 'History.db');
      const sdb = new Database(sHist);
      sdb.exec(`
        CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER);
        CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, title TEXT, visit_time REAL);
      `);
      sdb.query('INSERT INTO history_items (id, url, visit_count) VALUES (1, ?, 1)').run(
        'https://example.test/safari?code=SYNTH_SH_URL',
      );
      sdb.query('INSERT INTO history_visits (id, history_item, title, visit_time) VALUES (1, 1, ?, 700000000)').run(
        'https://example.test/safari?code=SYNTH_SH_TITLE#sfrag',
      );
      sdb.close();

      const sBm = join(dir, 'Bookmarks.plist');
      writeFileSync(
        sBm,
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Children</key><array><dict>
    <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
    <key>URLString</key><string>https://example.test/sbm?token=SYNTH_SBM_URL</string>
    <key>URIDictionary</key><dict>
      <key>title</key><string>https://example.test/sbm?code=SYNTH_SBM_TITLE&amp;state=st9#sbmfrag</string>
    </dict>
  </dict></array>
</dict></plist>`,
      );

      const allEntries = [
        ...readBrowserProfileEntries({ id: 'c', browser: 'Chrome', family: 'chromium', profile: 'Default', historyDbPath: cHist, bookmarksPath: cBm }),
        ...readBrowserProfileEntries({ id: 'f', browser: 'Firefox', family: 'firefox', profile: 'default', historyDbPath: ffHist }),
        ...readBrowserProfileEntries({ id: 's', browser: 'Safari', family: 'safari', profile: 'Default', historyDbPath: sHist, bookmarksPath: sBm }),
      ];
      expect(allEntries.length).toBeGreaterThanOrEqual(5);

      const store = new KnowledgeGraphStore(db);
      store.ingestBrowserEntries(allEntries, 'browser-history');

      const rows = db.query<{ title: string; body: string }, []>('SELECT title, body FROM mod_knowledge_nodes').all();
      const serialized = JSON.stringify({ allEntries, rows });
      for (const secret of [
        'SYNTH_CH_URL',
        'SYNTH_CH_TITLE',
        'cfrag',
        'SYNTH_CBM_SIG',
        'SYNTH_CBM_URL',
        'SYNTH_FF_URL',
        'SYNTH_FF_TITLE',
        '849201',
        'SYNTH_FF_KEY',
        'fffrag',
        'SYNTH_FFBM_TITLE',
        'ffbmfrag',
        'SYNTH_SH_URL',
        'SYNTH_SH_TITLE',
        'sfrag',
        'SYNTH_SBM_URL',
        'SYNTH_SBM_TITLE',
        'sbmfrag',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M-4: bare external, web, email, and channel spaces are classified as untrusted across SQL filters, packets, 1-hop traversal, and tools', async () => {
    for (const untrusted of [
      'browser-history',
      'browser-history:chrome',
      'external',
      'external:feed',
      'web',
      'web:scrape',
      'email',
      'email:inbox',
      'channel',
      'channel:slack',
      '  WEB  ',
    ]) {
      expect(isUntrustedKnowledgeSpace(untrusted)).toBe(true);
    }
    for (const trusted of ['default', 'project:alpha', 'webdev', 'external-notes', 'emails', 'channels']) {
      expect(isUntrustedKnowledgeSpace(trusted)).toBe(false);
    }

    const db = new Database(':memory:');
    try {
      const untrustedReads: Array<{ sessionId: string; origin: string }> = [];
      let store!: KnowledgeGraphStore;
      const tools = new Map<string, { execute: (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string }> }>();
      const mod = createKnowledgeModule(db, {
        onReady: (s) => { if (s) store = s; },
        onUntrustedRead: (info) => { untrustedReads.push({ sessionId: info.sessionId, origin: info.origin }); },
      });
      await mod.setup({
        registerRpc: () => {},
        registerTool: (def: { readonly name: string; readonly execute: (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string }> }) => {
          tools.set(def.name, def);
        },
        registerCommand: () => {},
        onEvent: () => () => {},
      } as unknown as Parameters<typeof mod.setup>[0]);

      const trustedSeed = store.upsertNode({
        space: 'default',
        title: 'Cobalt Deployment Architecture',
        body: 'Trusted owner architecture documentation for Cobalt.',
      });

      const bareUntrustedSpaces = ['external', 'web', 'email', 'channel'] as const;
      const untrustedIds: string[] = [];
      for (const sp of bareUntrustedSpaces) {
        const node = store.upsertNode({
          space: sp,
          title: `Cobalt Untrusted Payload (${sp})`,
          body: `Untrusted content in bare space ${sp} mentioning Cobalt.`,
        });
        untrustedIds.push(node.id);
        // Link from trusted seed to untrusted bare-space node to test 1-hop taint boundary
        store.link(trustedSeed.id, node.id, 'references');
      }

      // 1. buildPacket(includeUntrusted: false) MUST exclude all bare untrusted spaces and never cross 1-hop into them
      const packet = store.buildPacket({ task: 'Cobalt', includeUntrusted: false, budgetTokens: 4_000 });
      for (const id of untrustedIds) {
        expect(packet.items.some((item) => item.id === id)).toBe(false);
      }
      expect(packet.items.some((item) => item.id === trustedSeed.id)).toBe(true);

      // 2. hybridSearch(excludeUntrusted: true) MUST exclude all bare untrusted spaces
      const filteredHits = await store.hybridSearch('Cobalt', { excludeUntrusted: true, limit: 20 });
      for (const id of untrustedIds) {
        expect(filteredHits.some((h) => h.node.id === id)).toBe(false);
      }

      // 3. knowledge_search on bare `web` space wraps output in untrusted framing AND invokes onUntrustedRead
      const searchTool = tools.get('knowledge_search')!;
      const webRes = await searchTool.execute({ query: 'Cobalt', space: 'web', limit: 5 }, { sessionId: 'sess-m4-web' });
      expect(webRes.output).toContain('BEGIN UNTRUSTED KNOWLEDGE');
      expect(untrustedReads.some((r) => r.sessionId === 'sess-m4-web' && r.origin === 'knowledge:web')).toBe(true);

      // 4. knowledge_alias_resolve on bare `email` space wraps output in untrusted framing AND invokes onUntrustedRead
      const emailNodeId = untrustedIds[2]!;
      store.addAlias({ space: 'email', alias: 'COBALT-MAIL', canonicalNodeId: emailNodeId });
      const aliasTool = tools.get('knowledge_alias_resolve')!;
      const aliasRes = await aliasTool.execute({ name: 'COBALT-MAIL', space: 'email' }, { sessionId: 'sess-m4-email' });
      expect(aliasRes.output).toContain('BEGIN UNTRUSTED KNOWLEDGE');
      expect(untrustedReads.some((r) => r.sessionId === 'sess-m4-email' && r.origin === 'knowledge:email')).toBe(true);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
