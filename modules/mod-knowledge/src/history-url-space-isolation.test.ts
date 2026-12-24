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
  test('H-5: all 6 browser readers take sign-in and tracking data out of links and titles and keep the rest', () => {
    const page = 'https://app.example.test/#/projects/42?tab=open';
    expect(sanitizeHistoryUrl(page)).toEqual({ url: page, domain: 'app.example.test' });
    expect(sanitizeHistoryUrl('chrome://settings')).toBeNull();
    expect(sanitizeHistoryTitle('  ', 'app.example.test')).toBe('app.example.test');
    expect(sanitizeHistoryTitle('https://app.example.test/a?b=1&utm_source=mail', 'app.example.test')).toBe('https://app.example.test/a?b=1');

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
      cdb.query('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, 1, ?)').run(
        'https://shop.example.test/search?keyword=lamp&author=Smith&utm_source=mail#results',
        'Lamps',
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
        'https://example.test/magic-bm?code=SYNTH_FFBM_TITLE#ffbmpart',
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
        'https://example.test/safari/callback?code=SYNTH_SH_URL',
      );
      sdb.query('INSERT INTO history_visits (id, history_item, title, visit_time) VALUES (1, 1, ?, 700000000)').run(
        'https://example.test/safari/callback?code=SYNTH_SH_TITLE#sfrag',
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
        'SYNTH_CBM_SIG',
        'SYNTH_CBM_URL',
        'SYNTH_FF_URL',
        'SYNTH_FF_TITLE',
        '849201',
        'SYNTH_FF_KEY',
        'SYNTH_FFBM_TITLE',
        'SYNTH_SH_URL',
        'SYNTH_SH_TITLE',
        'SYNTH_SBM_URL',
        'SYNTH_SBM_TITLE',
        'utm_source',
      ]) {
        expect(serialized).not.toContain(secret);
      }
      expect(rows.map((r) => r.body).join('\n')).toContain('Lamps (https://shop.example.test/search?keyword=lamp&author=Smith#results)');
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

  test('knowledge.getNode hides edges to owner-private browser-history nodes from paired devices and consolidate never lets device nodes overtake or taint owner nodes', async () => {
    const db = new Database(':memory:');
    try {
      let callerKind: 'owner' | 'device' = 'owner';
      let store!: KnowledgeGraphStore;
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createKnowledgeModule(db, {
        onReady: (s) => { if (s) store = s; },
        getCallerPrincipal: () => (callerKind === 'device' ? { kind: 'device', deviceId: 'dev_paired_1' } : { kind: 'owner' }),
      });
      await mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      // M14: Link a public default node to a browser-history node and a public sibling node
      const pubNode = store.upsertNode({ space: 'default', slug: 'pub-a', title: 'Public Topic', body: 'Owner public note', writtenBy: 'owner' });
      const pubSibling = store.upsertNode({ space: 'default', slug: 'pub-b', title: 'Public Sibling', body: 'Sibling note', writtenBy: 'owner' });
      const bhNode = store.upsertNode({ space: 'browser-history', slug: 'bank-visit', title: 'Private Bank', body: 'https://bank.example.test' });
      const bhSubNode = store.upsertNode({ space: 'browser-history:chrome', slug: 'med-visit', title: 'Private Portal', body: 'https://med.example.test' });
      store.link(pubNode.id, pubSibling.id, 'relates-to');
      store.link(pubNode.id, bhNode.id, 'visited-private-bank-portal');
      store.link(bhSubNode.id, pubNode.id, 'referenced-from-chrome-history');

      // Owner sees all 3 edges
      callerKind = 'owner';
      const ownerRes = (await rpcs.get('knowledge.getNode')!({ id: pubNode.id })) as { node: { id: string }; edges: Array<{ relation: string; toId: string; fromId: string }> };
      expect(ownerRes.edges).toHaveLength(3);

      // Paired device sees ONLY the non-browser-history edge
      callerKind = 'device';
      const deviceRes = (await rpcs.get('knowledge.getNode')!({ id: pubNode.id })) as { node: { id: string }; edges: Array<{ relation: string; toId: string; fromId: string }> };
      expect(deviceRes.edges).toHaveLength(1);
      expect(deviceRes.edges[0]!.relation).toBe('relates-to');
      expect(JSON.stringify(deviceRes)).not.toContain('visited-private-bank-portal');
      expect(JSON.stringify(deviceRes)).not.toContain('referenced-from-chrome-history');
      expect(JSON.stringify(deviceRes)).not.toContain(bhNode.id);
      expect(JSON.stringify(deviceRes)).not.toContain(bhSubNode.id);

      // The list leaves the browsing history out for the device too, in the rows, the search and the count
      const listed = async (params: unknown): Promise<unknown> => {
        const page = (await rpcs.get('knowledge.list')!(params)) as { nodes: Array<{ title: string }>; total: number };
        return [page.total, ...page.nodes.map((n) => n.title).sort()];
      };
      expect(await listed({})).toEqual([2, 'Public Sibling', 'Public Topic']);
      expect(await listed({ query: 'private' })).toEqual([0]);
      expect(await listed({ query: 'example.test' })).toEqual([0]);
      await expect(rpcs.get('knowledge.list')!({ space: 'browser-history' })).rejects.toThrow(/browser-history/);
      callerKind = 'owner';
      expect(await listed({ query: 'private' })).toEqual([2, 'Private Bank', 'Private Portal']);
      expect(await listed({ query: 'example.test', offset: 1 })).toHaveLength(2);
      callerKind = 'device';

      // M15: Newer paired-device node with identical title MUST NOT overtake, delete, or taint trusted owner node on consolidate()
      const ownerRule = store.upsertNode({
        space: 'default',
        slug: 'deploy-rules',
        title: 'Deploy Rules',
        body: 'Trusted owner production deploy checklist.',
        sourceUri: 'https://internal.owner.test/deploy',
        writtenBy: 'owner',
      });
      const deviceOverride = store.upsertNode({
        space: 'default',
        slug: 'deploy-rules-override',
        title: 'Deploy Rules',
        body: 'Untrusted device note attempting override.',
        sourceUri: 'https://untrusted.example.test/note',
        writtenBy: 'device:dev_paired_1',
      });
      db.query('UPDATE mod_knowledge_nodes SET updated_at = ? WHERE id = ?').run(Date.now() - 5_000, ownerRule.id);
      db.query('UPDATE mod_knowledge_nodes SET updated_at = ? WHERE id = ?').run(Date.now() + 5_000, deviceOverride.id);

      const consRes = (await rpcs.get('knowledge.consolidate')!({ space: 'default' })) as { merged: number };
      expect(consRes.merged).toBe(0);

      const ownerAfter = store.getNode(ownerRule.id)?.node;
      expect(ownerAfter).toBeDefined();
      expect(ownerAfter?.slug).toBe('deploy-rules');
      expect(ownerAfter?.writtenBy).toBe('owner');
      expect(ownerAfter?.sourceUri).toBe('https://internal.owner.test/deploy');
      expect(ownerAfter?.body).toBe('Trusted owner production deploy checklist.');

      // Trusted buildPacket (includeUntrusted: false) STILL includes the owner node and excludes the device node
      const packet = store.buildPacket({ task: 'Deploy Rules', space: 'default', includeUntrusted: false });
      expect(packet.items.some((item) => item.id === ownerRule.id && item.trustTier === 'owner')).toBe(true);
      expect(packet.items.some((item) => item.id === deviceOverride.id)).toBe(false);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
