import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildUstarTar,
  computeEd25519SpkiFingerprint,
  installVerifiedBundle,
  MAX_PANEL_FORM_FIELDS,
  MAX_PANEL_MARKDOWN_BYTES,
  MAX_PANEL_METRICS,
  MAX_PANEL_PROGRESS,
  MAX_PANEL_TABLE_COLUMNS,
  MAX_PANEL_TABLE_ROWS,
  MAX_PANEL_TABS,
  MAX_PANEL_UI_HTML_BYTES,
  normalizePanelRenderOutput,
  parseMarketplaceIndex,
  PluginRuntimeHost,
  PluginTrustStore,
  signMarketplaceIndexV2,
  unpackBundleArchive,
  verifyMarketplaceIndexV2,
  type BundleCapabilities,
  type PinnedMarketplaceIndexEntry,
  type PluginRuntimePanelRegistration,
} from '../index.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function installPluginBundle(params: {
  readonly ecoDir: string;
  readonly trustStorePath: string;
  readonly id: string;
  readonly kind?: 'plugin' | 'skill';
  readonly capabilities?: Partial<BundleCapabilities>;
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly trustTier?: 'untrusted' | 'limited' | 'trusted';
}): string {
  const kind = params.kind ?? 'plugin';
  const manifest = {
    schemaVersion: 1,
    id: params.id,
    name: params.id,
    version: '1.0.0',
    description: `Test ${kind} ${params.id}`,
    kind,
    author: 'tester',
    capabilities: {
      runtime: params.capabilities?.runtime ?? (kind === 'plugin' ? ['register.tool', 'register.panel'] : []),
      tools: params.capabilities?.tools ?? [],
      hooks: params.capabilities?.hooks ?? [],
      configDomains: params.capabilities?.configDomains ?? [],
      channels: params.capabilities?.channels ?? [],
    },
  };
  const tarBytes = buildUstarTar([
    { path: 'goodvibes-bundle.json', content: JSON.stringify(manifest) },
    ...params.files,
  ]);
  const sha256 = createHash('sha256').update(tarBytes).digest('hex');
  const unpacked = unpackBundleArchive(tarBytes);
  const receipt = installVerifiedBundle({
    unpacked,
    source: { kind: 'file', location: `/tmp/${params.id}.tar`, sha256 },
    sha256,
    ecosystemDir: params.ecoDir,
    trustTier: 'untrusted',
  });
  if (params.trustTier && params.trustTier !== 'untrusted') {
    const store = new PluginTrustStore(params.trustStorePath);
    store.setTrust(params.id, params.trustTier, {
      kind,
      pluginDir: receipt.installDir,
      codeVerified: params.trustTier === 'trusted',
    });
  }
  return receipt.installDir;
}

describe('WL-P3-B3-01: PluginRuntimeHost allowedPlugins policy & untrusted quarantine', () => {
  test('enforces allowedPlugins allowlist on plugins and non-plugin bundles and keeps untrusted strictly quarantined', async () => {
    const work = makeTmpDir('gv-p3-allowlist-');
    const ecoDir = join(work, 'ecosystem');
    const trustStorePath = join(work, 'plugin-trust.json');

    installPluginBundle({
      ecoDir,
      trustStorePath,
      id: 'allowed-plug',
      capabilities: { runtime: ['register.tool'], tools: ['allowed_ping'] },
      files: [
        {
          path: 'index.js',
          content: `exports.activate = (api) => { api.registerTool('allowed_ping', { type: 'object', properties: {} }, () => 'pong'); };`,
        },
      ],
      trustTier: 'limited',
    });

    installPluginBundle({
      ecoDir,
      trustStorePath,
      id: 'blocked-plug',
      capabilities: { runtime: ['register.tool'], tools: ['blocked_ping'] },
      files: [
        {
          path: 'index.js',
          content: `exports.activate = (api) => { api.registerTool('blocked_ping', { type: 'object', properties: {} }, () => 'nope'); };`,
        },
      ],
      trustTier: 'limited',
    });

    installPluginBundle({
      ecoDir,
      trustStorePath,
      id: 'safe-untrusted-plug',
      capabilities: { runtime: ['register.panel', 'filesystem.read'] },
      files: [
        {
          path: 'index.js',
          content: `exports.activate = (api) => { api.registerPanel({ id: 'never-active', title: 'Never', render: () => 'nope' }); };`,
        },
      ],
      trustTier: 'untrusted',
    });

    installPluginBundle({
      ecoDir,
      trustStorePath,
      id: 'blocked-skill',
      kind: 'skill',
      files: [{ path: 'SKILL.md', content: '# Blocked Skill\nDo nothing.' }],
      trustTier: 'limited',
    });

    // 1. Bare ID allowlist: only allowed-plug activates; blocked-plug, blocked-skill, and untrusted plugin stay quarantined
    const host1 = new PluginRuntimeHost({
      ecosystemDir: ecoDir,
      trustStorePath,
      workspaceRoot: work,
      allowedPlugins: ['allowed-plug', 'safe-untrusted-plug'],
      callbacks: {},
    });
    try {
      const statuses = await host1.loadAll();
      const byId = new Map(statuses.map((s) => [`${s.kind ?? 'plugin'}:${s.id}`, s]));
      expect(byId.get('plugin:allowed-plug')?.state).toBe('active');
      expect(byId.get('plugin:blocked-plug')?.state).toBe('quarantined');
      expect(byId.get('plugin:blocked-plug')?.reason).toBe('managed_policy_not_allowed');
      expect(byId.get('skill:blocked-skill')?.state).toBe('quarantined');
      expect(byId.get('skill:blocked-skill')?.reason).toBe('managed_policy_not_allowed');
      // Even when listed in allowedPlugins, an untrusted plugin with ONLY safe capabilities MUST remain quarantined
      expect(byId.get('plugin:safe-untrusted-plug')?.state).toBe('quarantined');
      expect(byId.get('plugin:safe-untrusted-plug')?.reason).toBe('untrusted');
      expect(host1.listTools().map((t) => t.name)).toEqual(['allowed_ping']);
      expect(host1.listPanels()).toEqual([]);
      expect(host1.listSkillBundles()).toEqual([]);
    } finally {
      host1.dispose();
    }

    // 2. Qualified allowlist (`plugin:allowed-plug` and `skill:blocked-skill`)
    const host2 = new PluginRuntimeHost({
      ecosystemDir: ecoDir,
      trustStorePath,
      workspaceRoot: work,
      allowedPlugins: ['plugin:allowed-plug', 'skill:blocked-skill'],
      callbacks: {},
    });
    try {
      const statuses = await host2.loadAll();
      const byId = new Map(statuses.map((s) => [`${s.kind ?? 'plugin'}:${s.id}`, s]));
      expect(byId.get('plugin:allowed-plug')?.state).toBe('active');
      expect(byId.get('plugin:blocked-plug')?.state).toBe('quarantined');
      expect(byId.get('skill:blocked-skill')?.state).toBe('active');
    } finally {
      host2.dispose();
    }

    // 3. Empty allowlist `[]` refuses ALL plugins & bundles
    const host3 = new PluginRuntimeHost({
      ecosystemDir: ecoDir,
      trustStorePath,
      workspaceRoot: work,
      allowedPlugins: [],
      callbacks: {},
    });
    try {
      const statuses = await host3.loadAll();
      expect(statuses.every((s) => s.state === 'quarantined' && s.reason === 'managed_policy_not_allowed')).toBe(true);
      expect(host3.activeVmCount).toBe(0);
    } finally {
      host3.dispose();
    }
  });
});

describe('WL-P3-B3-02: Declarative Plugin UI widgets, pageSlot metadata, size bounds & redaction', () => {
  test('bridges slot/pageSlot, description, rich widgets, and redacts secrets across every field', async () => {
    const work = makeTmpDir('gv-p3-widgets-');
    const ecoDir = join(work, 'ecosystem');
    const trustStorePath = join(work, 'plugin-trust.json');
    const vaultSecret = 'gv_super_secret_token_9876543210';

    installPluginBundle({
      ecoDir,
      trustStorePath,
      id: 'rich-ui',
      capabilities: { runtime: ['register.panel'] },
      files: [
        {
          path: 'index.ts',
          content: `import { definePlugin } from '@goodvibes/plugin-sdk';
          export default definePlugin({
            activate(api) {
              api.registerPanel({
                id: 'dashboard',
                title: 'Ops Dashboard',
                slot: 'page',
                description: 'Monitors key ${vaultSecret}',
                render: () => ({
                  title: 'Ops Dashboard',
                  metrics: [
                    { label: 'Health', value: '99.9%', tone: 'good' },
                    { label: 'Token ${vaultSecret}', value: 'val=${vaultSecret}', tone: 'warn' },
                  ],
                  table: {
                    columns: ['Service', 'Secret ${vaultSecret}'],
                    rows: [['api', 'token=${vaultSecret}']],
                  },
                  markdown: '# Report\\n<script>alert(1)</script>[click](javascript:alert(1))\\nKey: ${vaultSecret}',
                  progress: [{ label: 'Sync ${vaultSecret}', value: 150, max: 100 }],
                  form: {
                    actionId: 'save-settings',
                    submitLabel: 'Save ${vaultSecret}',
                    fields: [
                      { name: 'env', label: 'Env ${vaultSecret}', kind: 'select', options: ['prod', '${vaultSecret}'], defaultValue: 'prod' },
                      { name: 'note', label: 'Note', kind: 'text', placeholder: 'Enter ${vaultSecret}', defaultValue: '${vaultSecret}' },
                      { name: 'enabled', label: 'Enabled', kind: 'toggle', defaultValue: true },
                    ],
                  },
                  tabs: [
                    { id: 'overview', label: 'Overview ${vaultSecret}', active: true },
                    { id: 'logs', label: 'Logs' },
                  ],
                  uiHtml: '<section><h1>Sandbox ${vaultSecret}</h1></section>',
                }),
                onAction: (actionId, payload) => ({ actionId, payload }),
              });

              api.registerPanel({
                id: 'work-slot-panel',
                title: 'Work Slot',
                pageSlot: 'work',
                render: () => 'work-ok',
              });
            },
          });`,
        },
      ],
      trustTier: 'limited',
    });

    const registeredPanels: PluginRuntimePanelRegistration[] = [];
    const host = new PluginRuntimeHost({
      ecosystemDir: ecoDir,
      trustStorePath,
      workspaceRoot: work,
      callbacks: {
        secretValuesProvider: () => [vaultSecret],
        registerPanel: (p) => registeredPanels.push(p),
      },
    });

    try {
      await host.loadAll();
      expect(registeredPanels.length).toBe(2);
      const dashReg = registeredPanels.find((p) => p.id === 'dashboard');
      const workReg = registeredPanels.find((p) => p.id === 'work-slot-panel');
      expect(dashReg?.slot).toBe('page');
      expect(workReg?.slot).toBe('work');

      const rendered = await host.renderPanel('rich-ui:dashboard', 120, 40);
      expect(rendered.slot).toBe('page');
      expect(rendered.hasActions).toBe(true);
      expect(rendered.description).not.toContain(vaultSecret);
      expect(rendered.content).not.toContain(vaultSecret);

      const s = rendered.structured;
      expect(s).toBeDefined();
      expect(s?.metrics?.length).toBe(2);
      expect(s?.metrics?.[0]).toEqual({ label: 'Health', value: '99.9%', tone: 'good' });
      expect(s?.metrics?.[1]?.label).not.toContain(vaultSecret);
      expect(s?.metrics?.[1]?.value).not.toContain(vaultSecret);

      expect(s?.table?.columns[1]).not.toContain(vaultSecret);
      expect(s?.table?.rows[0]?.[1]).not.toContain(vaultSecret);

      expect(s?.markdown).not.toContain('<script>');
      expect(s?.markdown).not.toContain('javascript:');
      expect(s?.markdown).not.toContain(vaultSecret);

      expect(s?.progress?.[0]?.value).toBe(100); // clamped to max
      expect(s?.progress?.[0]?.label).not.toContain(vaultSecret);

      expect(s?.form?.actionId).toBe('save-settings');
      expect(s?.form?.submitLabel).not.toContain(vaultSecret);
      expect(s?.form?.fields.length).toBe(3);
      expect(s?.form?.fields[0]?.options?.[1]).not.toContain(vaultSecret);
      expect(s?.form?.fields[1]?.placeholder).not.toContain(vaultSecret);
      expect(s?.form?.fields[1]?.defaultValue).not.toContain(vaultSecret);
      expect(s?.form?.fields[2]?.defaultValue).toBe(true);

      expect(s?.tabs?.[0]?.label).not.toContain(vaultSecret);
      expect(s?.tabs?.[0]?.active).toBe(true);

      expect(s?.uiHtml).toContain('<section>');
      expect(s?.uiHtml).not.toContain(vaultSecret);
    } finally {
      host.dispose();
    }
  });

  test('enforces strict widget count and byte size ceilings and rejects invalid panel slots', async () => {
    const oversized = normalizePanelRenderOutput({
      metrics: Array.from({ length: 50 }, (_, i) => ({ label: `M${i}`, value: String(i), tone: 'good' })),
      table: {
        columns: Array.from({ length: 30 }, (_, i) => `C${i}`),
        rows: Array.from({ length: 300 }, (_, r) => Array.from({ length: 30 }, (_, c) => `${r}:${c}`)),
      },
      markdown: `${'a'.repeat(MAX_PANEL_MARKDOWN_BYTES + 10_000)}<iframe src="evil"></iframe>`,
      progress: [
        { label: 'invalid-zero-max', value: 1, max: 0 },
        ...Array.from({ length: 30 }, (_, i) => ({ label: `P${i}`, value: i, max: 10 })),
      ],
      form: {
        actionId: 'submit',
        fields: Array.from({ length: 40 }, (_, i) => ({
          name: `f${i}`,
          label: `Field ${i}`,
          kind: 'text',
        })),
      },
      tabs: Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, label: `Tab ${i}` })),
      uiHtml: '<div>' + 'x'.repeat(MAX_PANEL_UI_HTML_BYTES + 8_192) + '</div>',
    });

    expect(oversized.structured?.metrics?.length).toBe(MAX_PANEL_METRICS);
    expect(oversized.structured?.table?.columns.length).toBe(MAX_PANEL_TABLE_COLUMNS);
    expect(oversized.structured?.table?.rows.length).toBe(MAX_PANEL_TABLE_ROWS);
    expect(oversized.structured?.table?.rows[0]?.length).toBe(MAX_PANEL_TABLE_COLUMNS);
    expect(Buffer.byteLength(oversized.structured?.markdown ?? '', 'utf8')).toBeLessThanOrEqual(MAX_PANEL_MARKDOWN_BYTES);
    expect(oversized.structured?.markdown).not.toContain('<iframe');
    expect(oversized.structured?.progress?.length).toBe(MAX_PANEL_PROGRESS);
    expect(oversized.structured?.progress?.every((p) => p.label !== 'invalid-zero-max')).toBe(true);
    expect(oversized.structured?.form?.fields.length).toBe(MAX_PANEL_FORM_FIELDS);
    expect(oversized.structured?.tabs?.length).toBe(MAX_PANEL_TABS);
    expect(Buffer.byteLength(oversized.structured?.uiHtml ?? '', 'utf8')).toBeLessThanOrEqual(MAX_PANEL_UI_HTML_BYTES);

    // Invalid slot inside sandboxed registerPanel must fail activation
    const work = makeTmpDir('gv-p3-badslot-');
    const ecoDir = join(work, 'ecosystem');
    const trustStorePath = join(work, 'plugin-trust.json');
    installPluginBundle({
      ecoDir,
      trustStorePath,
      id: 'bad-slot-plug',
      capabilities: { runtime: ['register.panel'] },
      files: [
        {
          path: 'index.js',
          content: `exports.activate = (api) => { api.registerPanel({ id: 'p1', title: 'Bad', slot: 'bogus', render: () => 'x' }); };`,
        },
      ],
      trustTier: 'limited',
    });
    const host = new PluginRuntimeHost({
      ecosystemDir: ecoDir,
      trustStorePath,
      workspaceRoot: work,
      callbacks: {},
    });
    try {
      const statuses = await host.loadAll();
      expect(statuses[0]?.state).toBe('error');
      expect(statuses[0]?.reason).toMatch(/slot/i);
    } finally {
      host.dispose();
    }
  });
});

describe('WL-P3-B3-05: Ed25519 Signed Plugin Catalog v2', () => {
  function sampleBundle(manifestPubkeyFingerprint?: string): PinnedMarketplaceIndexEntry {
    return {
      id: 'acme-plugin',
      name: 'Acme Plugin',
      version: '1.2.3',
      kind: 'plugin',
      description: 'Signed catalog test plugin',
      source: {
        kind: 'url',
        location: 'https://plugins.example.com/acme-plugin-1.2.3.tar',
        sha256: 'a'.repeat(64),
      },
      ...(manifestPubkeyFingerprint !== undefined ? { manifestPubkeyFingerprint } : {}),
      capabilities: {
        runtime: ['register.tool', 'register.panel'],
        toolCount: 2,
        hookCount: 0,
        configDomainCount: 1,
        channelCount: 0,
        highRisk: false,
      },
    };
  }

  test('verifies valid v2 signed catalog and rejects tampered, expired, untrusted, mismatched, and rollback catalogs', () => {
    const pubA = generateKeyPairSync('ed25519');
    const privPemA = pubA.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPemA = pubA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const fpA = computeEd25519SpkiFingerprint(pubPemA);

    const pubB = generateKeyPairSync('ed25519');
    const privPemB = pubB.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPemB = pubB.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const fpB = computeEd25519SpkiFingerprint(pubPemB);

    const publishedAt = '2026-01-01T00:00:00.000Z';
    const expiresAt = '2026-06-01T00:00:00.000Z';
    const validNowMs = Date.parse('2026-03-01T00:00:00.000Z');
    const expiredNowMs = Date.parse('2026-06-02T00:00:00.000Z');

    const signed = signMarketplaceIndexV2({
      catalogId: 'official-v4',
      sequence: 42,
      publishedAt,
      expiresAt,
      bundles: [sampleBundle(fpB)],
      privateKeyPem: privPemA,
      publicKeyPem: pubPemA,
    });

    expect(signed.version).toBe(2);
    expect(signed.publisherKeyFingerprint).toBe(fpA);
    expect(signed.bundles[0]?.manifestPubkeyFingerprint).toBe(fpB);

    // 1. Valid verification & parseMarketplaceIndex with strict options
    const okVerify = verifyMarketplaceIndexV2(signed, {
      trustedPublisherFingerprints: [fpA],
      minSequence: 42,
      nowMs: validNowMs,
    });
    expect(okVerify.valid).toBe(true);
    expect(okVerify.catalogId).toBe('official-v4');
    expect(okVerify.sequence).toBe(42);
    expect(okVerify.publisherKeyFingerprint).toBe(fpA);

    const parsed = parseMarketplaceIndex(signed, {
      requireSigned: true,
      trustedPublisherFingerprints: [fpA],
      minSequence: 40,
      nowMs: validNowMs,
    });
    expect(parsed.version).toBe(2);
    expect(parsed.bundles[0]?.manifestPubkeyFingerprint).toBe(fpB);

    // 2. Tampered bundle payload MUST fail
    const tamperedBundle = {
      ...signed,
      bundles: [{ ...signed.bundles[0]!, version: '9.9.9' }],
    };
    expect(verifyMarketplaceIndexV2(tamperedBundle, { nowMs: validNowMs }).valid).toBe(false);
    expect(() => parseMarketplaceIndex(tamperedBundle, { nowMs: validNowMs })).toThrow(/verification failed/i);

    // 3. Injected extra top-level field MUST fail
    const injectedExtra = { ...signed, extraInjected: true };
    expect(verifyMarketplaceIndexV2(injectedExtra, { nowMs: validNowMs }).valid).toBe(false);
    expect(() => parseMarketplaceIndex(injectedExtra, { nowMs: validNowMs })).toThrow(/verification failed/i);

    // 4. Expired catalog MUST fail
    const expiredRes = verifyMarketplaceIndexV2(signed, { nowMs: expiredNowMs });
    expect(expiredRes.valid).toBe(false);
    expect(expiredRes.reason).toMatch(/expired/i);
    expect(() => parseMarketplaceIndex(signed, { nowMs: expiredNowMs })).toThrow(/expired/i);

    // 5. Untrusted publisher key MUST fail (key B signed legitimately, only key A trusted)
    const signedByB = signMarketplaceIndexV2({
      catalogId: 'official-v4',
      sequence: 43,
      publishedAt,
      expiresAt,
      bundles: [sampleBundle()],
      privateKeyPem: privPemB,
    });
    const untrustedRes = verifyMarketplaceIndexV2(signedByB, {
      trustedPublisherFingerprints: [fpA],
      nowMs: validNowMs,
    });
    expect(untrustedRes.valid).toBe(false);
    expect(untrustedRes.reason).toMatch(/untrusted/i);
    expect(() =>
      parseMarketplaceIndex(signedByB, { trustedPublisherFingerprints: [fpA], nowMs: validNowMs }),
    ).toThrow(/untrusted/i);

    // 6. Mismatched publisherKeyFingerprint MUST fail
    const mismatchedFp = { ...signed, publisherKeyFingerprint: fpB };
    const mismatchRes = verifyMarketplaceIndexV2(mismatchedFp, { nowMs: validNowMs });
    expect(mismatchRes.valid).toBe(false);
    expect(mismatchRes.reason).toMatch(/mismatch/i);

    // 7. Rollback sequence (< minSequence) MUST fail
    const rollbackRes = verifyMarketplaceIndexV2(signed, {
      trustedPublisherFingerprints: [fpA],
      minSequence: 43,
      nowMs: validNowMs,
    });
    expect(rollbackRes.valid).toBe(false);
    expect(rollbackRes.reason).toMatch(/rollback/i);
    expect(() =>
      parseMarketplaceIndex(signed, { trustedPublisherFingerprints: [fpA], minSequence: 43, nowMs: validNowMs }),
    ).toThrow(/rollback/i);

    // 8. v1 unsigned index works by default, and is refused when requireSigned: true
    const v1Raw = { version: 1, bundles: [sampleBundle()] };
    expect(parseMarketplaceIndex(v1Raw).version).toBe(1);
    expect(() => parseMarketplaceIndex(v1Raw, { requireSigned: true })).toThrow(/signed v2 catalog is required/i);

    // 9. Invalid manifestPubkeyFingerprint is rejected
    expect(() =>
      parseMarketplaceIndex({
        version: 1,
        bundles: [{ ...sampleBundle(), manifestPubkeyFingerprint: 'not-64-hex' }],
      }),
    ).toThrow(/manifestPubkeyFingerprint/i);
  });
});
