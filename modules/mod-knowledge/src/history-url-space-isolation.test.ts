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

  test('browser-history scrubber closes custom-scheme, schemeless/protocol-relative Basic Auth, localhost/intranet, matrix %23, and linear-time ReDoS vectors', () => {
    const customScheme = sanitizeHistoryTitle(
      'Open vscode://auth/callback?code=SYNTH_VSC_1&state=SYNTH_CSRF_1#vfrag',
      'example.test',
    );
    expect(customScheme).toBe('Open vscode://auth/callback');
    expect(customScheme).not.toContain('SYNTH_VSC_1');
    expect(customScheme).not.toContain('vfrag');

    const schemelessBasic = sanitizeHistoryTitle(
      ['user', ':', 'synth_k_pw1', '@example.test/dashboard'].join(''),
      'example.test',
    );
    expect(schemelessBasic).toBe('example.test/dashboard');
    expect(schemelessBasic).not.toContain('synth_k_pw1');

    const protoRelBasic = sanitizeHistoryTitle(
      ['see //', 'admin', ':', 'synth_k_pw2', '@internal.example.test/dash'].join(''),
      'internal.example.test',
    );
    expect(protoRelBasic).toBe('see //internal.example.test/dash');
    expect(protoRelBasic).not.toContain('synth_k_pw2');

    const nestedQueryBasic = sanitizeHistoryUrl(
      ['https://example.test/?next=', 'user', ':', 'synth_k_pw3', '@example.test/app'].join(''),
    );
    expect(nestedQueryBasic).not.toBeNull();
    expect(nestedQueryBasic!.url).not.toContain('synth_k_pw3');

    const localhostCb = sanitizeHistoryTitle(
      'localhost:3000/callback?code=SYNTH_LOC_1&state=SYNTH_LOC_2#lfrag',
      'localhost',
    );
    expect(localhostCb).toBe('localhost:3000/callback');

    const intranetCb = sanitizeHistoryTitle(
      'intranet/auth?code=SYNTH_INTRA_1&sid=SYNTH_INTRA_2',
      'intranet',
    );
    expect(intranetCb).toBe('intranet/auth');

    const matrixHash = sanitizeHistoryUrl('https://example.test/app;v1%23/reset/opaque99887766');
    expect(matrixHash).not.toBeNull();
    expect(matrixHash!.url).toBe('https://example.test/app;v1');
    expect(matrixHash!.url).not.toContain('opaque99887766');

    const adv = `? ${'a.'.repeat(8190)}a`;
    const t0 = performance.now();
    sanitizeHistoryTitle(adv, 'example.test');
    expect(performance.now() - t0).toBeLessThan(150);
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

  test('browser-history scrubber closes encoded-#, double-encoded matrix, path-embedded URL, bare userinfo, space-query, and bracketed IPv6 bypasses', () => {
    const cardSpaced = ['4111', '1111', '1111', '1111'].join('%20');
    const urlVectors: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['https://example.test/auth/api_key%3Dsupersecret12345%23section', ['supersecret12345', 'section']],
      ['https://example.test/auth/Bearer%20secret_bearer_token_9999%23top', ['secret_bearer_token_9999', 'top']],
      [`https://example.test/pay/${cardSpaced}%23receipt`, ['4111', 'receipt']],
      ['https://example.test/app/items%253bjsessionid%253DSECRET_SESSION_999', ['SECRET_SESSION_999']],
      ['https://example.test/app/items%253bcode%253DOAUTH_CODE_12345', ['OAUTH_CODE_12345']],
      [['https://proxy.example.test/fetch/custom://', 'admin', ':', 'synth_k_p1', '@internal.corp/cb'].join(''), ['synth_k_p1']],
      [['https://proxy.example.test/fetch/https://', 'admin', ':', 'synth_k_p2', '%40internal.corp/cb'].join(''), ['synth_k_p2']],
      [['https://proxy.example.test/fetch/custom://', 'admin', '%3A', 'synth_k_p3', '%40internal.corp/cb'].join(''), ['synth_k_p3']],
      [['https://proxy.example.test/connect/', 'admin', ':', 'synth_k_p4', '@internal.corp'].join(''), ['synth_k_p4']],
      [['https://proxy.example.test/connect/', 'admin', ':', 'synth_k_p5', '@[::1]:8080'].join(''), ['synth_k_p5']],
      ['https://example.test/search?next=my+page%3Fcode%3DOAUTH_SECRET', ['OAUTH_SECRET']],
      ['https://example.test/search?q=hello+world%26sig%3Ddeadbeef1234', ['deadbeef1234']],
      ['https://example.test/search?q=hello+world%3Bsession%3DSESS_999', ['SESS_999']],
      ['https://example.test/search?q=my+page%23access_token%3DSECRET_FRAG', ['SECRET_FRAG']],
    ];
    for (const [rawUrl, forbidden] of urlVectors) {
      const clean = sanitizeHistoryUrl(rawUrl);
      expect(clean).not.toBeNull();
      for (const f of forbidden) {
        expect(clean!.url).not.toContain(f);
      }
    }

    // Benign email path segment & plain fragment stay intact, and redacted query markers stay literal
    expect(sanitizeHistoryUrl('https://example.test/users/alice@example.test')?.url).toBe('https://example.test/users/alice@example.test');
    expect(sanitizeHistoryUrl('https://example.test/search?q=issue+%2342')?.url).toBe('https://example.test/search?q=issue+%2342');
    const synthApiKey = ['sk', 'proj', 'AbCdEf1234567890GhIjKlMnOp'].join('-');
    const redactedQuery = sanitizeHistoryUrl(`https://docs.example.test/search?q=${synthApiKey}&page=2`);
    expect(redactedQuery?.url).toBe('https://docs.example.test/search?q=[REDACTED_API_KEY]&page=2');

    // Schemeless bracketed IPv6 authority in titles
    const ipv6Title = sanitizeHistoryTitle(
      ['admin', ':', 'synth_k_ipv6_pw', '@[::1]:8080/cb?code=SYNTH_K_IPV6_CODE#access_token=xyz'].join(''),
      'fallback.test',
    );
    expect(ipv6Title).toBe('[::1]:8080/cb');
    expect(ipv6Title).not.toContain('synth_k_ipv6_pw');
    expect(ipv6Title).not.toContain('SYNTH_K_IPV6_CODE');
    expect(ipv6Title).not.toContain('access_token');
  });

  test('H4 & H5: fails closed on depth-3 custom-scheme encoded-@ hosts and depth-4 space-prefixed / tolerant query payloads', () => {
    const wrapNested = (leaf: string, hops: number): string => {
      let cur = leaf;
      for (let i = hops; i >= 1; i -= 1) {
        cur = `https://hop${i}.example.test/?next=${encodeURIComponent(cur)}`;
      }
      return cur;
    };

    const h4Direct = ['myapp://', 'alice', '%3A', 'SuperSecretPass99', '%40example.com/ok'].join('');
    const h4Double = ['myapp://', 'alice', '%253A', 'SuperSecretPass99', '%2540example.com/ok'].join('');
    for (const payload of [h4Direct, `open ${h4Direct}`, h4Double]) {
      const clean = sanitizeHistoryUrl(wrapNested(payload, 4));
      expect(clean).not.toBeNull();
      expect(clean!.url).not.toContain('SuperSecretPass99');
      expect(clean!.url).not.toContain('alice');
      expect(clean!.url).toContain('REDACTED_NESTED_URL');
    }
    const shallow = sanitizeHistoryUrl(wrapNested(h4Direct, 3));
    expect(shallow).not.toBeNull();
    expect(shallow!.url).not.toContain('SuperSecretPass99');
    expect(shallow!.url).not.toContain('alice');
    expect(shallow!.url).toContain('example.com');

    const credsTarget = ['user', ':', 'supersecretpass', '@internal.example/p'].join('');
    const h5Vectors: ReadonlyArray<readonly [string, readonly string[]]> = [
      [`note ?safe=${credsTarget}`, ['supersecretpass', 'internal.example']],
      [`note ;safe=${credsTarget}`, ['supersecretpass', 'internal.example']],
      [`note &safe=${credsTarget}`, ['supersecretpass', 'internal.example']],
      ['note ?safe=host.example/cb?code=oauth_code_12345', ['oauth_code_12345']],
      [`safe=${credsTarget} trailing`, ['supersecretpass', 'internal.example']],
    ];
    for (const [leaf, forbidden] of h5Vectors) {
      const clean = sanitizeHistoryUrl(wrapNested(leaf, 5));
      expect(clean).not.toBeNull();
      for (const secret of forbidden) {
        expect(clean!.url).not.toContain(secret);
      }
      expect(clean!.url).toContain('REDACTED_NESTED_URL');
    }
  });

  test('strips password-only Basic Auth (:password@host) and WHATWG single-slash / mixed-slash special-scheme credentials in URLs and titles with full sanitizer parity', () => {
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
      const viaQuery = sanitizeHistoryUrl(`https://outer.example.test/go?next=${encodeURIComponent(vec)}`);
      expect(viaQuery).not.toBeNull();
      expect(viaQuery!.url).not.toContain(pw);
      expect(viaQuery!.url).not.toContain('tok_secret');

      const viaPath = sanitizeHistoryUrl(`https://outer.example.test/go/${encodeURIComponent(vec)}/done`);
      expect(viaPath).not.toBeNull();
      expect(viaPath!.url).not.toContain(pw);
      expect(viaPath!.url).not.toContain('tok_secret');

      const titleSingle = sanitizeHistoryTitle(vec, 'outer.example.test');
      expect(titleSingle).not.toContain(pw);
      expect(titleSingle).not.toContain('tok_secret');

      const titleInline = sanitizeHistoryTitle(`Opened (${vec}) now`, 'outer.example.test');
      expect(titleInline).not.toContain(pw);
      expect(titleInline).not.toContain('tok_secret');
    }

    expect(sanitizeHistoryUrl(`https://outer.example.test/go/https:/${userPass}evil.test/p`)!.url).not.toContain(pw);
    expect(sanitizeHistoryUrl(`https://outer.example.test/go/${passOnly}dev.azure.com/org`)!.url).not.toContain(pw);
    expect(sanitizeHistoryTitle('Contact alice@example.com — https: enabled', 'example.com')).toBe(
      'Contact alice@example.com — https: enabled',
    );
  });
});
