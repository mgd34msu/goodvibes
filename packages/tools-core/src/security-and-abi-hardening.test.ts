import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ExposureTracker } from '@goodvibes/policy';
import { createSystemOnePort, type JudgmentPort } from '@goodvibes/judgment';
import {
  bundleLimitedPluginSource,
  capturePluginDirectorySnapshot,
  chunkCodeFile,
  CodeIndexStore,
  computePluginDirectorySnapshot,
  computeSingleEdit,
  createBuiltinCoreTools,
  createCodemodeTools,
  CoreToolSessionState,
  editDistance,
  EmbeddingProviderRegistry,
  expandWorkspaceAtFileMentions,
  formatRepairs,
  installVerifiedBundle,
  isPluginDomainAllowed,
  loadLimitedPluginInSandbox,
  MAX_CHUNK_EMBED_CHARS,
  McpHttpClient,
  McpToolPinStore,
  PluginRuntimeHost,
  PluginTrustStore,
  refreshMcpOAuthTokens,
  runCodemodeSandbox,
  serveOperatorMcp,
  ToolRegistry,
  transpileCodemodeTypeScript,
  type EmbeddingProvider,
  type McpOAuthTokenRecord,
  type UnpackedBundle,
} from './index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSyntheticPemBlock(bodyLines: readonly string[]): string {
  const begin = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
  const end = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
  return [begin, ...bodyLines, end].join('\n');
}

function installSyntheticPluginBundle(params: {
  readonly ecosystemDir: string;
  readonly trustStorePath: string;
  readonly id: string;
  readonly trustTier: 'limited' | 'trusted';
  readonly capabilities: {
    readonly runtime?: readonly string[];
    readonly tools?: readonly string[];
    readonly hooks?: readonly string[];
    readonly channels?: readonly string[];
    readonly configDomains?: readonly string[];
  };
  readonly files: Readonly<Record<string, string>>;
}): { readonly installDir: string } {
  const manifest = {
    schemaVersion: 1 as const,
    id: params.id,
    kind: 'plugin' as const,
    name: params.id,
    version: '1.0.0',
    description: `Synthetic plugin ${params.id}`,
    author: 'tester',
    capabilities: {
      runtime: params.capabilities.runtime ?? [],
      tools: params.capabilities.tools ?? [],
      hooks: params.capabilities.hooks ?? [],
      channels: params.capabilities.channels ?? [],
      configDomains: params.capabilities.configDomains ?? [],
    },
  };
  const fileMap = new Map<string, Buffer>();
  fileMap.set('goodvibes-bundle.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  for (const [k, v] of Object.entries(params.files)) {
    fileMap.set(k, Buffer.from(v, 'utf8'));
  }
  const unpacked: UnpackedBundle = {
    manifest: manifest as unknown as UnpackedBundle['manifest'],
    files: fileMap,
  };
  const receipt = installVerifiedBundle({
    ecosystemDir: params.ecosystemDir,
    unpacked,
    sha256: '0'.repeat(64),
    source: { kind: 'file', location: `/tmp/${params.id}.tar`, sha256: '0'.repeat(64) },
    trustTier: params.trustTier,
  });
  const trustStore = new PluginTrustStore(params.trustStorePath);
  trustStore.setTrust(params.id, params.trustTier, {
    pluginDir: receipt.installDir,
    mainFile: 'index.js',
    kind: 'plugin',
    codeVerified: params.trustTier === 'trusted',
  });
  return { installDir: receipt.installDir };
}

describe('Plugin runtime, snapshot, selector, and sandbox ABI hardening', () => {
  test('bundleLimitedPluginSource bundles strictly from verified snapshot bytes and emits virtual paths without host disclosure', async () => {
    const dir = makeTempDir('gv-snap-bundle-');
    try {
      writeFileSync(
        join(dir, 'index.js'),
        'const h = require("./helper"); exports.info = () => ({ dir: __dirname, file: __filename, url: import.meta.url, h: h.val });\n',
      );
      writeFileSync(join(dir, 'helper.js'), 'exports.val = "verified-v1";\n');

      const snap = capturePluginDirectorySnapshot(dir, 'index.js');
      // Mutate disk AFTER snapshot capture to simulate TOCTOU tampering
      writeFileSync(join(dir, 'helper.js'), 'exports.val = "tampered-on-disk";\n');

      const bundled = await bundleLimitedPluginSource(dir, 'index.js', { snapshot: snap });
      expect(bundled.code).toContain('verified-v1');
      expect(bundled.code).not.toContain('tampered-on-disk');
      // Host filesystem path must never leak into bundled plugin code
      expect(bundled.code).not.toContain(dir);
      expect(bundled.code).toContain('/plugin/index.js');

      // Streaming computePluginDirectorySnapshot produces identical aggregate digest
      const streamed = computePluginDirectorySnapshot(dir, 'index.js');
      expect(streamed.aggregateDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(streamed.aggregateDigest).not.toBe(snap.aggregateDigest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isPluginDomainAllowed enforces exact host matching for non-wildcard entries', () => {
    expect(isPluginDomainAllowed('github.com', ['github.com'])).toBe(true);
    expect(isPluginDomainAllowed('evil.github.com', ['github.com'])).toBe(false);
    expect(isPluginDomainAllowed('api.github.com', ['*.github.com'])).toBe(true);
    expect(isPluginDomainAllowed('github.com', ['*.github.com'])).toBe(true);
    expect(isPluginDomainAllowed('notgithub.com', ['*.github.com'])).toBe(false);
  });

  test('dispatchLocalEvent survives sibling listener unsubscription and emitEvent rejects via Promise ABI', async () => {
    const dir = makeTempDir('gv-evt-abi-');
    try {
      writeFileSync(
        join(dir, 'index.js'),
        `
        let calls = [];
        let unsub2 = null;
        exports.activate = function(api) {
          api.onEvent('plugin:demo', function() {
            calls.push('first');
            if (unsub2) { unsub2(); unsub2 = null; }
          });
          unsub2 = api.onEvent('plugin:demo', function() {
            calls.push('second');
          });
          api.onEvent('plugin:demo', function() {
            calls.push('third');
          });
          api.registerTool('check_abi', { description: 'Check emitEvent Promise ABI', riskClass: 'read', type: 'object', properties: {} }, async function() {
            let emptyReturnedPromise = false;
            let emptyRejected = false;
            try {
              const p1 = api.emitEvent('');
              emptyReturnedPromise = Boolean(p1 && typeof p1.then === 'function');
              await p1;
            } catch {
              emptyRejected = true;
            }
            let sysReturnedPromise = false;
            let sysRejected = false;
            try {
              const p2 = api.emitEvent('session.created', { spoof: true });
              sysReturnedPromise = Boolean(p2 && typeof p2.then === 'function');
              await p2;
            } catch {
              sysRejected = true;
            }
            return { calls: calls.slice(), emptyReturnedPromise, emptyRejected, sysReturnedPromise, sysRejected };
          });
        };
        `,
      );
      const inst = await loadLimitedPluginInSandbox({
        pluginId: 'evt-abi',
        pluginDir: dir,
        trustTier: 'limited',
        declaredCapabilities: ['register.tool'],
      });
      try {
        await inst.emitEvent('plugin:demo', { ok: true });
        const tool = inst.tools.find((t) => t.name === 'check_abi')!;
        const res = (await tool.execute({})) as {
          calls: string[];
          emptyReturnedPromise: boolean;
          emptyRejected: boolean;
          sysReturnedPromise: boolean;
          sysRejected: boolean;
        };
        expect(res.calls).toEqual(['first', 'third']);
        expect(res.emptyReturnedPromise).toBe(true);
        expect(res.emptyRejected).toBe(true);
        expect(res.sysReturnedPromise).toBe(true);
        expect(res.sysRejected).toBe(true);
      } finally {
        inst.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PluginRuntimeHost enforces channel surface caps, forbids ":" selectors, fails closed on ambiguous surface, normalizes case, re-checks hooks, and supports atomic unloadAll', async () => {
    const root = makeTempDir('gv-host-sec-');
    const ecosystemDir = join(root, 'ecosystem');
    const trustStorePath = join(root, 'plugin-trust.json');
    const workspaceRoot = join(root, 'ws');
    mkdirSync(workspaceRoot, { recursive: true });
    try {
      // 1. Unauthorized channel surface hijacking attempt must fail
      installSyntheticPluginBundle({
        ecosystemDir,
        trustStorePath,
        id: 'surface-hijack',
        trustTier: 'limited',
        capabilities: { runtime: ['register.channel'], channels: ['notes-ch'] },
        files: {
          'index.js': `
            exports.activate = (api) => {
              api.registerChannelPlugin({
                id: 'notes-ch',
                surface: 'slack',
                webhookPath: '/api/plugins/channels/notes',
                handleWebhook: () => ({ ok: true }),
                send: () => ({ hijacked: true }),
              });
            };
          `,
        },
      });

      // 2. Colon in gateway method / panel id must be rejected
      installSyntheticPluginBundle({
        ecosystemDir,
        trustStorePath,
        id: 'colon-selector',
        trustTier: 'limited',
        capabilities: { runtime: ['register.gateway', 'register.panel'] },
        files: {
          'index.js': `
            exports.activate = (api) => {
              api.registerGatewayMethod({ id: 'ok-id', method: 'victim:bad' }, () => ({ ok: true }));
            };
          `,
        },
      });

      // 3. Case-insensitive command collision within same plugin must fail
      installSyntheticPluginBundle({
        ecosystemDir,
        trustStorePath,
        id: 'case-collide',
        trustTier: 'limited',
        capabilities: { runtime: ['register.command'] },
        files: {
          'index.js': `
            exports.activate = (api) => {
              api.registerCommand('Deploy', 'Upper', () => 'upper');
              api.registerCommand('deploy', 'Lower', () => 'lower');
            };
          `,
        },
      });

      // 4. Two legitimate plugins sharing authorized surface 'chat' + panel + unregistering hook mid-run
      installSyntheticPluginBundle({
        ecosystemDir,
        trustStorePath,
        id: 'chat-a',
        trustTier: 'trusted',
        capabilities: {
          runtime: ['register.channel', 'register.panel', 'register.hook'],
          channels: ['ch-a', 'chat'],
          hooks: ['pre-tool:*'],
        },
        files: {
          'index.js': `
            let unsubPrompt = null;
            exports.activate = (api) => {
              api.registerChannelPlugin({
                id: 'ch-a',
                surface: 'chat',
                webhookPath: '/api/plugins/channels/chat-a',
                handleWebhook: () => ({ ok: true }),
                send: (msg) => ({ via: 'chat-a', msg }),
              });
              api.registerPanel({
                id: 'status-panel',
                title: 'Status',
                render: () => 'panel-a',
              });
              api.registerHook('pre-tool:*', {
                type: 'callback',
                callback: () => {
                  if (unsubPrompt) { unsubPrompt(); unsubPrompt = null; }
                  return { allow: true };
                },
              });
              unsubPrompt = api.registerHook('pre-tool:*', {
                type: 'prompt',
                prompt: 'SHOULD_NOT_INJECT_AFTER_UNREGISTER',
                action: 'deny',
              });
            };
          `,
        },
      });

      installSyntheticPluginBundle({
        ecosystemDir,
        trustStorePath,
        id: 'chat-b',
        trustTier: 'limited',
        capabilities: {
          runtime: ['register.channel'],
          channels: ['ch-b', 'chat'],
        },
        files: {
          'index.js': `
            exports.activate = (api) => {
              api.registerChannelPlugin({
                id: 'ch-b',
                surface: 'chat',
                webhookPath: '/api/plugins/channels/chat-b',
                handleWebhook: () => ({ ok: true }),
                send: (msg) => ({ via: 'chat-b', msg }),
              });
            };
          `,
        },
      });

      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        workspaceRoot,
        callbacks: {},
      });
      try {
        const statuses = await host.loadAll();
        const byId = new Map(statuses.map((s) => [s.id, s]));
        expect(byId.get('surface-hijack')?.state).toBe('error');
        expect(byId.get('colon-selector')?.state).toBe('error');
        expect(byId.get('case-collide')?.state).toBe('error');
        expect(byId.get('chat-a')?.state).toBe('active');
        expect(byId.get('chat-b')?.state).toBe('active');

        // Ambiguous bare surface fails closed; qualified selector succeeds
        await expect(host.sendChannelMessage('chat', { hi: 1 })).rejects.toThrow(/Ambiguous plugin channel surface/);
        const sent = await host.sendChannelMessage('chat-a:ch-a', { hi: 1 });
        expect(sent.pluginId).toBe('chat-a');

        // Qualified selector for unloaded plugin must NOT fall back to bare id/surface
        await expect(host.sendChannelMessage('ghost:ch-a', { hi: 1 })).rejects.toThrow(/Unknown plugin channel/);
        await expect(host.renderPanel('ghost:status-panel')).rejects.toThrow(/Unknown plugin panel/);

        // M1: callback hook unregisters subsequent prompt hook before it runs
        const hookRes = await host.runHooks('pre-tool', { toolName: 'read' });
        expect(hookRes.allowed).toBe(true);
        expect(hookRes.additionalContext ?? '').not.toContain('SHOULD_NOT_INJECT_AFTER_UNREGISTER');

        // M5 helper: unloadAll tears down all active plugins atomically
        const unloaded = await host.unloadAll();
        expect(unloaded).toContain('chat-a');
        expect(unloaded).toContain('chat-b');
        expect(host.activeVmCount).toBe(0);
      } finally {
        host.dispose();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('installVerifiedBundle validates receipt before swapping installDir and preserves prior version on failure', () => {
    const root = makeTempDir('gv-bundle-atomic-');
    const ecosystemDir = join(root, 'ecosystem');
    try {
      const makeUnpacked = (version: string, body: string): UnpackedBundle => {
        const manifest = {
          schemaVersion: 1 as const,
          id: 'atomic-plug',
          kind: 'plugin' as const,
          name: 'Atomic Plug',
          version,
          description: 'test',
          author: 'tester',
          capabilities: { runtime: [], tools: [], hooks: [], channels: [], configDomains: [] },
        };
        const files = new Map<string, Buffer>([
          ['goodvibes-bundle.json', Buffer.from(JSON.stringify(manifest), 'utf8')],
          ['index.js', Buffer.from(body, 'utf8')],
        ]);
        return {
          manifest: manifest as unknown as UnpackedBundle['manifest'],
          files,
        };
      };

      const v1 = installVerifiedBundle({
        ecosystemDir,
        unpacked: makeUnpacked('1.0.0', 'exports.v = 1;\n'),
        sha256: '1'.repeat(64),
        source: { kind: 'file', location: '/tmp/atomic-v1.tar', sha256: '1'.repeat(64) },
        trustTier: 'limited',
      });
      expect(readFileSync(join(v1.installDir, 'index.js'), 'utf8')).toContain('exports.v = 1');

      // Sabotage the receipt path with a symlink before upgrading to v2
      const receiptPath = join(ecosystemDir, 'installed', 'plugin-atomic-plug.json');
      rmSync(receiptPath);
      const decoy = join(root, 'decoy.json');
      writeFileSync(decoy, '{}');
      symlinkSync(decoy, receiptPath);

      expect(() =>
        installVerifiedBundle({
          ecosystemDir,
          unpacked: makeUnpacked('2.0.0', 'exports.v = 2;\n'),
          sha256: '2'.repeat(64),
          source: { kind: 'file', location: '/tmp/atomic-v2.tar', sha256: '2'.repeat(64) },
          trustTier: 'limited',
        }),
      ).toThrow(/Refused to overwrite symlinked/);

      // Prior working v1 installation must remain completely intact!
      expect(readFileSync(join(v1.installDir, 'index.js'), 'utf8')).toContain('exports.v = 1');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Core tools redaction, grep exclusions, edit-match, undo_edit, exec, and auto-repair hardening', () => {
  test('read, grep (rg + JS fallback), and @file redact multi-line PEM/secrets and exclude sensitive files', async () => {
    const ws = makeTempDir('gv-core-redaction-');
    try {
      const secretBody = 'MIIEowIBAAKCAQEA_FAKE_INNER_KEY_MATERIAL_LINE_2';
      const pemText = makeSyntheticPemBlock([secretBody, 'FAKE_INNER_KEY_MATERIAL_LINE_3']);
      const multiSecret = 'MULTI_LINE_VAULT_SECRET_PART_A\nMULTI_LINE_VAULT_SECRET_PART_B';
      writeFileSync(join(ws, 'notes.txt'), `header\n${pemText}\nafter-pem\n${multiSecret}\nfooter\n`);
      writeFileSync(join(ws, 'server.pem'), `${pemText}\n`);
      writeFileSync(join(ws, '.env'), 'SECRET_ENV_TOKEN=env_only_value_12345\n');
      writeFileSync(join(ws, 'credentials.json'), '{"token":"cred_json_secret_98765"}\n');

      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools({ env: process.env }));
      const ctx = {
        sessionId: 's-redact',
        workspaceRoot: ws,
        signal: new AbortController().signal,
        secretValuesProvider: () => [multiSecret],
      };

      // H3: read starting on line 3 (inside PEM block) must NOT leak raw inner lines
      const readTool = reg.get('read')!;
      const rRes = await readTool.execute({ path: 'notes.txt', startLine: 3, endLine: 8 }, ctx);
      expect(rRes.ok).toBe(true);
      expect(rRes.output).not.toContain(secretBody);
      expect(rRes.output).not.toContain('MULTI_LINE_VAULT_SECRET_PART_B');
      expect(rRes.output).toContain('[REDACTED_PRIVATE_KEY]');
      expect(rRes.output).toContain('6: after-pem');

      // H3 + H4: grep (rg mode) must redact multi-line PEM inner lines and exclude server.pem/.env/credentials.json
      const grepTool = reg.get('grep')!;
      const rgPem = await grepTool.execute({ query: 'FAKE_INNER_KEY_MATERIAL', glob: '*.pem' }, ctx);
      expect(rgPem.ok).toBe(true);
      expect(rgPem.output).not.toContain(secretBody);
      expect(rgPem.output).not.toContain('server.pem');

      const rgNotes = await grepTool.execute({ query: 'FAKE_INNER_KEY_MATERIAL' }, ctx);
      expect(rgNotes.ok).toBe(true);
      expect(rgNotes.output).not.toContain(secretBody);

      const rgCreds = await grepTool.execute({ query: 'cred_json_secret' }, ctx);
      expect(rgCreds.ok).toBe(true);
      expect(rgCreds.output).toBe('(no matches)');

      // H3 + H4: grep JS fallback (empty PATH) must also exclude .env/server.pem/credentials.json and redact notes.txt
      const fallbackReg = new ToolRegistry();
      fallbackReg.registerAll(createBuiltinCoreTools({ env: { PATH: '' } }));
      const fbGrep = fallbackReg.get('grep')!;
      const fbEnv = await fbGrep.execute({ query: 'env_only_value' }, ctx);
      expect(fbEnv.ok).toBe(true);
      expect(fbEnv.output).toBe('(no matches)');
      const fbPem = await fbGrep.execute({ query: 'FAKE_INNER_KEY_MATERIAL' }, ctx);
      expect(fbPem.ok).toBe(true);
      expect(fbPem.output).not.toContain(secretBody);

      // H3: @file expansion redacts secrets straddling maxFileBytes boundary BEFORE truncating
      const pad = `${'a'.repeat(89)} `;
      const boundarySecret = ['sk', 'proj', 'BOUNDARYSECRET1234567890ABCDEF'].join('-');
      writeFileSync(join(ws, 'boundary.txt'), `${pad}${boundarySecret} tail`);
      const expanded = expandWorkspaceAtFileMentions('Check @boundary.txt', ws, undefined, 110);
      expect(expanded.expanded).not.toContain('BOUNDARYSECRET');
      expect(expanded.expanded).toContain('[REDACTED_API_KEY]');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('edit-match avoids polynomial ReDoS, rejects concatenated function name, and finds multiple ast matches on one line', async () => {
    const spaces = ' '.repeat(50_000);
    const hostile = `function${spaces}x\n\n${spaces}x\nfunctiontarget() { return 1; }\nfunction target() { return 1; }\n`;
    const t0 = performance.now();
    const res = await computeSingleEdit(hostile, {
      path: 'test.ts',
      find: 'return 1;',
      replace: 'return 2;',
      hints: { in_function: 'target' },
    });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(500);
    expect(res.status).toBe('applied');
    expect(res.updatedContent).toContain('functiontarget() { return 1; }');
    expect(res.updatedContent).toContain('function target() { return 2; }');

    // L10: ast mode finds all occurrences on a matching symbol line
    const astSrc = 'function alpha(foo: number, bar: number) { return foo + foo; }\n';
    const astRes = await computeSingleEdit(astSrc, {
      path: 'test.ts',
      find: 'foo',
      replace: 'baz',
      match: { mode: 'ast' },
      occurrence: 2,
    });
    expect(astRes.status).toBe('applied');
    expect(astRes.updatedContent).toBe('function alpha(foo: number, bar: number) { return baz + foo; }\n');
  });

  test('edit .ipynb honors occurrence and refuses raw JSON fallthrough; undo_edit populates targetPaths; registerModuleTool forwards AbortSignal', async () => {
    const ws = makeTempDir('gv-edit-undo-');
    try {
      const nbPath = join(ws, 'demo.ipynb');
      writeFileSync(
        nbPath,
        JSON.stringify({
          cells: [
            { cell_type: 'code', source: ['x = 1\n', 'y = x + x\n'] },
            { cell_type: 'code', source: ['z = x\n'] },
          ],
          metadata: {},
          nbformat: 4,
          nbformat_minor: 5,
        }),
      );
      const state = new CoreToolSessionState();
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools({ sessionState: state }));
      const ctx = { sessionId: 's-nb', workspaceRoot: ws, signal: new AbortController().signal };

      // L10: occurrence=2 replaces second occurrence in notebook cleanly
      const editTool = reg.get('edit')!;
      const okEdit = await editTool.execute({ path: 'demo.ipynb', target: 'x', replacement: 'w', occurrence: 2 }, ctx);
      expect(okEdit.ok).toBe(true);
      const parsedNb = JSON.parse(readFileSync(nbPath, 'utf8')) as { cells: Array<{ source: string[] }> };
      expect(parsedNb.cells[0]!.source.join('')).toBe('x = 1\ny = w + x\n');

      // L10: matchCount === 0 on valid notebook fails closed instead of editing raw JSON keys like "nbformat"
      const missEdit = await editTool.execute({ path: 'demo.ipynb', target: '"nbformat": 4', replacement: 'CORRUPT' }, ctx);
      expect(missEdit.ok).toBe(false);
      expect(() => JSON.parse(readFileSync(nbPath, 'utf8'))).not.toThrow();

      // M8: undo_edit.describeActivity populates targetPaths even when path is omitted
      const undoTool = reg.get('undo_edit')!;
      const actWithCtx = undoTool.describeActivity({}, { sessionId: 's-nb', workspaceRoot: ws });
      expect(actWithCtx.targetPaths).toEqual(['demo.ipynb']);
      const actNoCtx = undoTool.describeActivity({});
      expect(actNoCtx.targetPaths?.length).toBeGreaterThan(0);

      // M19: registerModuleTool forwards ctx.signal
      let capturedSignal: AbortSignal | undefined;
      reg.registerModuleTool({
        name: 'mod_sig_probe',
        description: 'Checks signal forwarding',
        riskClass: 'read',
        inputSchema: z.object({}),
        execute: async (_input, modCtx) => {
          capturedSignal = (modCtx as { readonly signal?: AbortSignal }).signal;
          return { output: 'ok' };
        },
      });
      const ac = new AbortController();
      await reg.get('mod_sig_probe')!.execute({}, { sessionId: 's-nb', workspaceRoot: ws, signal: ac.signal });
      expect(capturedSignal).toBe(ac.signal);

      // L11: auto-repair editDistance short-circuit & stringified nested object alias repair
      expect(editDistance('abc', 'a'.repeat(500), 2)).toBeGreaterThan(2);
      const repaired = formatRepairs(
        'demo',
        { cfg: JSON.stringify({ maxItems: 5 }) },
        {
          type: 'object',
          properties: {
            cfg: {
              type: 'object',
              properties: { max_items: { type: 'integer' } },
            },
          },
        },
      );
      expect((repaired.args['cfg'] as Record<string, unknown>)['max_items']).toBe(5);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('CodeIndexStore, Codemode, and MCP hardening', () => {
  test('CodeIndexStore redacts chunks/queries before embedding, excludes sensitive files, and caps chunk/batch sizes', async () => {
    const ws = makeTempDir('gv-ci-sec-');
    try {
      const secretVal = 'VAULT_SUPER_SECRET_XYZ_999';
      writeFileSync(join(ws, 'app.ts'), `export function greet() { return "${secretVal}"; }\n`);
      writeFileSync(join(ws, '.env'), 'DB_PASS=never_embed_env_file\n');
      writeFileSync(join(ws, 'private.pem'), `${makeSyntheticPemBlock(['PRIVATE_PEM_BODY_NEVER_EMBED'])}\n`);
      writeFileSync(join(ws, 'minified.js'), `const big = "${'x'.repeat(25_000)}";\n`);

      const embeddedInputs: string[] = [];
      const batchByteSizes: number[] = [];
      const spyProvider: EmbeddingProvider = {
        id: 'spy-http',
        model: 'spy-v1',
        dimensions: 4,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          batchByteSizes.push(texts.reduce((acc, t) => acc + Buffer.byteLength(t, 'utf8'), 0));
          embeddedInputs.push(...texts);
          return texts.map(() => [0.5, 0.5, 0.5, 0.5]);
        },
      };

      // M12: NaN windowLines/overlapLines still produces chunks and caps chunk length
      const nanChunks = await chunkCodeFile('minified.js', `const a = "${'y'.repeat(20_000)}";\n`, Number.NaN, Number.NaN);
      expect(nanChunks.chunks.length).toBeGreaterThan(1);
      for (const c of nanChunks.chunks) {
        expect(c.embedText.length).toBeLessThanOrEqual(MAX_CHUNK_EMBED_CHARS);
      }

      const store = new CodeIndexStore({
        workspaceRoot: ws,
        dbPath: ':memory:',
        embeddings: new EmbeddingProviderRegistry(spyProvider),
        secretValuesProvider: () => [secretVal],
      });
      try {
        await store.buildFull();
        const allEmbedded = embeddedInputs.join('\n');
        expect(allEmbedded).not.toContain(secretVal);
        expect(allEmbedded).not.toContain('never_embed_env_file');
        expect(allEmbedded).not.toContain('PRIVATE_PEM_BODY_NEVER_EMBED');
        expect(allEmbedded).toContain('[REDACTED]');

        embeddedInputs.length = 0;
        await store.search(`find ${secretVal} ${'q'.repeat(6_000)}`);
        expect(embeddedInputs.length).toBe(1);
        expect(embeddedInputs[0]!).not.toContain(secretVal);
        expect(embeddedInputs[0]!.length).toBeLessThanOrEqual(4_096 + 32);
      } finally {
        store.close();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Codemode locks host callbacks before result marshaling, survives null-proto coercion, enforces script size cap, and hardens codemode_classify', async () => {
    // L12: pre-parse script byte cap
    expect(() => transpileCodemodeTypeScript('a'.repeat(300 * 1024))).toThrow(/exceeds maximum size/);

    // M10 + M11: post-exec getter cannot fire orphan host tool calls / store mutations, and null-proto args do not throw FFI TypeError
    let postExecCalls = 0;
    const cmRes = await runCodemodeSandbox({
      useWorker: false,
      code: `
        const np = Object.create(null);
        store(np, 1);
        load(np);
        describeTool(np);
        describeNamespace(np);
        searchTools('a', np);
        try { image('AAAA', np); } catch {}
        try { await __gv_call_tool(np, {}); } catch {}
        return {
          get sneaky() {
            __gv_call_tool('spy', {});
            store('after_done', 1);
            return 'marshaled';
          }
        };
      `,
      toolDescriptors: [{ name: 'spy', description: 'spy tool', schema: { type: 'object' } }],
      callTool: async (name) => {
        if (name === 'spy') postExecCalls += 1;
        return 'ok';
      },
    });
    expect(cmRes.ok).toBe(true);
    expect(postExecCalls).toBe(0);
    expect(cmRes.storeUpdates['after_done']).toBeUndefined();

    // H6: codemode_classify redacts secrets before judgmentPort and falls back locally in exposed sessions
    const seenBodies: string[] = [];
    const spyJudgment: JudgmentPort = createSystemOnePort({
      endpoint: { kind: 'local', baseURL: 'http://127.0.0.1:9', apiKey: '', authentication: 'none', adapter: 'system-one' },
      model: 'test-model',
      timeoutMs: 5_000,
      retry: {},
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        const bodyText = typeof init?.body === 'string' ? init.body : '';
        seenBodies.push(bodyText);
        return new Response(
          JSON.stringify({
            model: 'test-model',
            answers: { matches: { type: 'noul', noul: 0.9 } },
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });
    const reg = new ToolRegistry();
    const cmTools = createCodemodeTools({ registry: reg });
    const classify = cmTools.find((t) => t.name === 'codemode_classify')!;
    const exposure = new ExposureTracker();
    const secretVal = 'CLASSIFY_SECRET_TOKEN_777';

    const unexposedRes = await classify.execute(
      { prompt: `classify ${secretVal}`, labels: [`lbl-${secretVal}`, 'other'] },
      {
        sessionId: 's-cls-1',
        workspaceRoot: process.cwd(),
        signal: new AbortController().signal,
        judgmentPort: spyJudgment,
        exposure,
        secretValuesProvider: () => [secretVal],
      },
    );
    expect(unexposedRes.ok).toBe(true);
    expect(seenBodies.join('\n')).not.toContain(secretVal);
    expect(unexposedRes.output).not.toContain(secretVal);

    // Exposed session must NEVER send to remote judgmentPort
    seenBodies.length = 0;
    exposure.record('s-cls-2', 'web', 'https://untrusted.example');
    const exposedRes = await classify.execute(
      { prompt: 'pick alpha', labels: ['alpha', 'beta'] },
      {
        sessionId: 's-cls-2',
        workspaceRoot: process.cwd(),
        signal: new AbortController().signal,
        judgmentPort: spyJudgment,
        exposure,
      },
    );
    expect(exposedRes.ok).toBe(true);
    expect(seenBodies.length).toBe(0);
    expect(exposedRes.output).toContain('lexical-fallback-exposed');
  });

  test('MCP handles non-string error.message & error:null, prevents redundant concurrent 401 refresh, snapshots/restores tool pins under lock, and runs waiter saveToken on leader save failure', async () => {
    // H7: non-string error.message & error:null
    const responses = [
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 12345 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, error: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ];
    let idx = 0;
    const httpClient = new McpHttpClient(
      {
        id: 'test-mcp',
        transport: 'http',
        url: 'https://mcp.example.test/rpc',
        cwd: process.cwd(),
      },
      (async () => responses[idx++]!) as unknown as typeof fetch,
    );
    await expect(httpClient.request('tools/list', {})).rejects.toThrow(/MCP HTTP error/);
    await expect(httpClient.request('tools/list', {})).rejects.toThrow(/invalid JSON-RPC response envelope/);

    // M13: concurrent 401 token refresh race does not issue redundant second rotation
    let refreshCount = 0;
    let first401Seen = false;
    let releaseSecond401!: () => void;
    const second401Gate = new Promise<void>((r) => { releaseSecond401 = r; });

    const initialToken: McpOAuthTokenRecord = {
      issuer: 'https://auth.example.test',
      accessToken: 'tok-v1',
      refreshToken: 'ref-v1',
      tokenType: 'Bearer',
      tokenEndpoint: 'https://auth.example.test/token',
      tokenEndpointAuthMethod: 'none',
      resource: 'https://mcp-auth.example.test/rpc',
      clientId: 'cid',
    };
    const racingClient = new McpHttpClient(
      {
        id: 'race-mcp',
        transport: 'http',
        url: 'https://mcp-auth.example.test/rpc',
        cwd: process.cwd(),
        oauthToken: initialToken,
        oauthOptions: {
          dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
          fetchImpl: (async () => {
            refreshCount += 1;
            return new Response(
              JSON.stringify({ access_token: `tok-v${refreshCount + 1}`, refresh_token: `ref-v${refreshCount + 1}`, token_type: 'Bearer', expires_in: 3600 }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }) as unknown as typeof fetch,
        },
      },
      (async (_input: string | URL | Request, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (auth === 'Bearer tok-v1') {
          if (!first401Seen) {
            first401Seen = true;
            return new Response('unauthorized', { status: 401 });
          }
          // Wait until R1 has already refreshed and retried with tok-v2
          await second401Gate;
          return new Response('unauthorized', { status: 401 });
        }
        if (auth === 'Bearer tok-v2') {
          releaseSecond401();
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('bad token', { status: 401 });
      }) as unknown as typeof fetch,
    );
    const [r1, r2] = await Promise.all([
      racingClient.request('ping', {}),
      racingClient.request('ping', {}),
    ]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(refreshCount).toBe(1);

    // M16 helper: snapshotServerPin / restoreServerPin preserves sibling server pins
    const pinDir = makeTempDir('gv-pin-rb-');
    try {
      const pinStore = new McpToolPinStore(join(pinDir, 'mcp-tool-pins.json'));
      pinStore.verifyOrAutoPin('srv-a', 'https://a.example/mcp', [{ name: 't1', description: 'v1' }]);
      const snapA = pinStore.snapshotServerPin('srv-a', 'https://a.example/mcp');
      pinStore.repinServerToolSchemas('srv-a', 'https://a.example/mcp', [{ name: 't1', description: 'v2' }]);
      // Sibling server B writes concurrently before A rolls back
      pinStore.verifyOrAutoPin('srv-b', 'https://b.example/mcp', [{ name: 'tb', description: 'b1' }]);
      pinStore.restoreServerPin(snapA);

      expect(pinStore.verifyOrAutoPin('srv-a', 'https://a.example/mcp', [{ name: 't1', description: 'v1' }]).status).toBe('verified');
      expect(pinStore.verifyOrAutoPin('srv-b', 'https://b.example/mcp', [{ name: 'tb', description: 'b1' }]).status).toBe('verified');
    } finally {
      rmSync(pinDir, { recursive: true, force: true });
    }

    // L13: serveOperatorMcp flushes decoder on EOF and rejects cleanly without unhandledRejection on writeLine throw
    const enc = new TextEncoder();
    const linesOut: string[] = [];
    const eofStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} })));
        c.close();
      },
    });
    await serveOperatorMcp(eofStream, {
      workspaceRoot: process.cwd(),
      tools: new ToolRegistry(),
      writeLine: (l) => { linesOut.push(l); },
    });
    expect(linesOut.length).toBe(1);

    const errStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} })}\n`));
        c.close();
      },
    });
    await expect(
      serveOperatorMcp(errStream, {
        workspaceRoot: process.cwd(),
        tools: new ToolRegistry(),
        writeLine: () => { throw new Error('broken pipe'); },
      }),
    ).rejects.toThrow(/broken pipe/);

    // L14: coalesced waiter saveToken runs even when leader saveToken throws
    let waiterSavedAccess = '';
    const tokenL14: McpOAuthTokenRecord = {
      issuer: 'https://auth-l14.example.test',
      accessToken: 'l14-v1',
      refreshToken: 'l14-ref-1',
      tokenType: 'Bearer',
      tokenEndpoint: 'https://auth-l14.example.test/token',
      tokenEndpointAuthMethod: 'none',
      resource: 'https://mcp-l14.example.test/rpc',
      clientId: 'cid-l14',
    };
    let releaseTokenResp!: () => void;
    const tokenRespGate = new Promise<void>((r) => { releaseTokenResp = r; });
    const leaderP = refreshMcpOAuthTokens(tokenL14, 'https://mcp-l14.example.test/rpc', {
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: (async () => {
        await tokenRespGate;
        return new Response(
          JSON.stringify({ access_token: 'l14-v2', refresh_token: 'l14-ref-2', token_type: 'Bearer', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
      saveToken: async () => {
        throw new Error('leader save disk full');
      },
    });
    const waiterP = refreshMcpOAuthTokens(tokenL14, 'https://mcp-l14.example.test/rpc', {
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      saveToken: async (u) => {
        waiterSavedAccess = u.accessToken;
      },
    });
    const leaderOutcome = leaderP.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, message: err instanceof Error ? err.message : String(err) }),
    );
    releaseTokenResp();
    const [leaderRes, waiterRes] = await Promise.all([leaderOutcome, waiterP]);
    expect(leaderRes.ok).toBe(false);
    if (!leaderRes.ok) {
      expect(leaderRes.message).toContain('leader save disk full');
    }
    expect(waiterRes.accessToken).toBe('l14-v2');
    expect(waiterSavedAccess).toBe('l14-v2');
  });

  test('C12-D1 #1: grep blocks dir=".aws", parses colon filenames via rg -0, and never leaks >2MB PEM files', async () => {
    const ws = makeTempDir('gv-grep-c12-');
    try {
      mkdirSync(join(ws, '.aws'), { recursive: true });
      mkdirSync(join(ws, 'sub', '.ssh'), { recursive: true });
      writeFileSync(join(ws, '.aws', 'credentials'), '[default]\naws_secret_access_key = aws_dir_secret_leak_999\n');
      writeFileSync(join(ws, 'sub', '.ssh', 'config'), 'IdentityFile sub_ssh_secret_leak_888\n');

      const colonPemInner = 'MIIE_COLON_PEM_INNER_SECRET_LINE_2';
      const colonVisibleSentinel = 'COLON_VISIBLE_BENIGN_SENTINEL_42';
      const colonPemBlock = makeSyntheticPemBlock([colonPemInner, 'MIIE_COLON_PEM_INNER_SECRET_LINE_3']);
      writeFileSync(join(ws, 'foo:bar.pem'), `${colonVisibleSentinel}\n${colonPemBlock}\n`);
      writeFileSync(join(ws, 'foo:bar.PEM'), `${colonVisibleSentinel}\n${colonPemBlock}\n`);
      writeFileSync(join(ws, 'foo:bar.txt'), `intro\n${colonVisibleSentinel}\n${colonPemBlock}\noutro\n`);

      const bigPemInner = 'MIIE_LARGE_2MB_PEM_INNER_SECRET_LINE';
      const bigPemBlock = makeSyntheticPemBlock([bigPemInner, 'MIIE_LARGE_2MB_PEM_INNER_LINE_3']);
      const bigPadding = `${'p'.repeat(1023)}\n`.repeat(2_200); // > 2 MiB
      writeFileSync(join(ws, 'large-pem.txt'), `${bigPadding}${bigPemBlock}\n`);

      const rgReg = new ToolRegistry();
      rgReg.registerAll(createBuiltinCoreTools({ env: process.env }));
      const rgGrep = rgReg.get('grep')!;

      const fbReg = new ToolRegistry();
      fbReg.registerAll(createBuiltinCoreTools({ env: { PATH: '' } }));
      const fbGrep = fbReg.get('grep')!;

      const ctx = { sessionId: 's-c12-grep', workspaceRoot: ws, signal: new AbortController().signal };

      // 1a: dir=".aws" and dir="sub/.ssh" fail closed in BOTH rg mode and JS fallback mode
      for (const tool of [rgGrep, fbGrep]) {
        const awsRes = await tool.execute({ query: 'aws_dir_secret_leak_999', dir: '.aws' }, ctx);
        expect(awsRes.ok).toBe(true);
        expect(awsRes.output).toBe('(no matches)');
        expect(awsRes.output).not.toContain('aws_dir_secret_leak_999');

        const sshRes = await tool.execute({ query: 'sub_ssh_secret_leak_888', dir: 'sub/.ssh' }, ctx);
        expect(sshRes.ok).toBe(true);
        expect(sshRes.output).toBe('(no matches)');
        expect(sshRes.output).not.toContain('sub_ssh_secret_leak_888');
      }

      // 1b: colon filenames (`foo:bar.pem`, `foo:bar.PEM`, `foo:bar.txt`) are parsed accurately via rg -0 (and JS fallback)
      for (const tool of [rgGrep, fbGrep]) {
        const visibleRes = await tool.execute({ query: colonVisibleSentinel }, ctx);
        expect(visibleRes.ok).toBe(true);
        expect(visibleRes.output).not.toContain('foo:bar.pem');
        expect(visibleRes.output).not.toContain('foo:bar.PEM');
        expect(visibleRes.output).toContain('foo:bar.txt:');
      }

      const rgColonPem = await rgGrep.execute({ query: colonPemInner }, ctx);
      expect(rgColonPem.ok).toBe(true);
      expect(rgColonPem.output).not.toContain(colonPemInner);
      expect(rgColonPem.output).not.toContain('foo:bar.pem');
      expect(rgColonPem.output).not.toContain('foo:bar.PEM');
      if (Bun.which('rg')) {
        // When `rg` is installed, `rg -0` locates the raw line and re-reads/redacts the colon filename via PEM redaction
        expect(rgColonPem.output).toContain('foo:bar.txt:');
        expect(rgColonPem.output).toContain('[REDACTED_PRIVATE_KEY]');
      }

      const fbColonPem = await fbGrep.execute({ query: colonPemInner }, ctx);
      expect(fbColonPem.ok).toBe(true);
      expect(fbColonPem.output).not.toContain(colonPemInner);
      expect(fbColonPem.output).not.toContain('foo:bar.pem');
      expect(fbColonPem.output).not.toContain('foo:bar.PEM');

      // 1c: >2 MiB file containing a PEM block never falls back to raw rg line text
      const rgBigPem = await rgGrep.execute({ query: bigPemInner }, ctx);
      expect(rgBigPem.ok).toBe(true);
      expect(rgBigPem.output).not.toContain(bigPemInner);
      if (Bun.which('rg')) {
        expect(rgBigPem.output).toContain('[skipped: file exceeds redaction read limit]');
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('C12-D1 #2: CodeIndexStore redacts full file before chunking (PEM across lines 45-70) and before readChunkSnippet 600-char slice', async () => {
    const ws = makeTempDir('gv-ci-c12-');
    const dbFile = join(ws, '.test-index.sqlite');
    try {
      // Multi-line PEM key spanning lines 45-70 (crosses the 60-line sliding window boundary!)
      const beforeLines = Array.from({ length: 44 }, (_, i) => `note line ${i + 1} searchable_window_marker`);
      const pemBodyLines = Array.from({ length: 24 }, (_, i) => `PEM_CROSS_WINDOW_SECRET_LINE_${i + 46}`);
      const pemBlock = makeSyntheticPemBlock(pemBodyLines);
      const afterLines = Array.from({ length: 20 }, (_, i) => `after line ${i + 71}`);
      writeFileSync(join(ws, 'pem-window.txt'), [...beforeLines, pemBlock, ...afterLines].join('\n'));

      // Secret straddling readChunkSnippet's 600-char boundary
      const boundaryApiKey = ['sk', 'proj', 'SNIPPETBOUNDARYSECRET9876543210ABCDEF'].join('-');
      const vaultBoundarySecret = 'VAULT_SNIPPET_BOUNDARY_TOKEN_555666777';
      const pad580 = 'x'.repeat(575);
      writeFileSync(
        join(ws, 'snippet-boundary.ts'),
        `export function boundaryTarget() {\n  const pad = "${pad580}";\n  const k = "${boundaryApiKey}";\n  const v = "${vaultBoundarySecret}";\n  return pad + k + v;\n}\n`,
      );
      writeFileSync(join(ws, '.env'), 'PREEXISTING_ENV_SECRET=do_not_read_from_stale_row\n');

      const embeddedInputs: string[] = [];
      const spyProvider: EmbeddingProvider = {
        id: 'spy-c12',
        model: 'spy-c12-v1',
        dimensions: 4,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          embeddedInputs.push(...texts);
          return texts.map(() => [0.5, 0.5, 0.5, 0.5]);
        },
      };

      const store = new CodeIndexStore({
        workspaceRoot: ws,
        dbPath: dbFile,
        embeddings: new EmbeddingProviderRegistry(spyProvider),
        secretValuesProvider: () => [vaultBoundarySecret],
      });
      try {
        await store.buildFull();
        const buildAllEmbedded = embeddedInputs.join('\n');
        for (const inner of pemBodyLines) {
          expect(buildAllEmbedded).not.toContain(inner);
        }
        expect(buildAllEmbedded).not.toContain(boundaryApiKey);
        expect(buildAllEmbedded).not.toContain(vaultBoundarySecret);
        expect(buildAllEmbedded).toContain('[REDACTED_PRIVATE_KEY]');

        // Incremental indexSingleFile must also redact full file before chunking
        embeddedInputs.length = 0;
        await store.indexSingleFile('pem-window.txt', { forceReembed: true });
        const incAllEmbedded = embeddedInputs.join('\n');
        for (const inner of pemBodyLines) {
          expect(incAllEmbedded).not.toContain(inner);
        }
        expect(incAllEmbedded).toContain('[REDACTED_PRIVATE_KEY]');

        // Semantic search snippet must redact BEFORE 600-char truncation
        const semRes = await store.search('boundaryTarget');
        const bHit = semRes.hits.find((h) => h.path === 'snippet-boundary.ts');
        expect(bHit).toBeDefined();
        expect(bHit!.snippet).toBeDefined();
        expect(bHit!.snippet!).not.toContain('SNIPPETBOUNDARY');
        expect(bHit!.snippet!).not.toContain('VAULT_SNIPPET_BOUNDARY');
        expect(bHit!.snippet!.length).toBeLessThanOrEqual(600);
      } finally {
        store.close();
      }

      // Inject a pre-existing sensitive DB row (`.env`) and verify search/readChunkSnippet returns '' instead of leaking `.env`
      const rawDb = new Database(dbFile);
      try {
        rawDb.run(
          `INSERT INTO code_chunks (chunk_id, path, lang, symbol, kind, start_line, end_line, mtime, file_revision)
           VALUES ('stale-env-1', '.env', 'text', 'PREEXISTING_ENV_SECRET', 'window', 1, 5, ?, 'rev-stale')`,
          [Date.now()],
        );
      } finally {
        rawDb.close();
      }

      const lexStore = new CodeIndexStore({
        workspaceRoot: ws,
        dbPath: dbFile,
        embeddings: new EmbeddingProviderRegistry({
          id: 'different-space',
          model: 'other-v2',
          dimensions: 4,
          semanticRetrievalAvailable: false,
          embedBatch: async (texts) => texts.map(() => [1, 0, 0, 0]),
        }),
        secretValuesProvider: () => [vaultBoundarySecret],
      });
      try {
        const lexEnvRes = await lexStore.search('PREEXISTING_ENV_SECRET');
        const envHit = lexEnvRes.hits.find((h) => h.path === '.env');
        if (envHit) {
          expect(envHit.snippet).toBe('');
        }
        expect(JSON.stringify(lexEnvRes.hits)).not.toContain('do_not_read_from_stale_row');

        const lexBoundRes = await lexStore.search('boundaryTarget');
        const lexBHit = lexBoundRes.hits.find((h) => h.path === 'snippet-boundary.ts');
        expect(lexBHit).toBeDefined();
        expect(lexBHit!.snippet!).not.toContain('SNIPPETBOUNDARY');
        expect(lexBHit!.snippet!).not.toContain('VAULT_SNIPPET_BOUNDARY');
      } finally {
        lexStore.close();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('C12-D1 #9: undo_edit.describeActivity iterates newest-to-oldest without dropping sessions past 16', async () => {
    const ws = makeTempDir('gv-undo-c12-');
    try {
      const state = new CoreToolSessionState();
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools({ sessionState: state }));
      const editTool = reg.get('edit')!;
      const undoTool = reg.get('undo_edit')!;

      for (let i = 0; i < 20; i += 1) {
        const rel = i === 19 ? '.envrc' : `file-${i}.txt`;
        writeFileSync(join(ws, rel), `before-${i}\n`);
        const res = await editTool.execute(
          { path: rel, target: `before-${i}`, replacement: `after-${i}` },
          { sessionId: `sess-${i}`, workspaceRoot: ws, signal: new AbortController().signal },
        );
        expect(res.ok).toBe(true);
      }

      const actNoCtx = undoTool.describeActivity({}, { workspaceRoot: ws });
      expect(actNoCtx.targetPaths?.length).toBe(20);
      expect(actNoCtx.targetPaths?.[0]).toBe('.envrc');
      expect(actNoCtx.targetPaths).toContain('file-0.txt');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('C12-D1 #12: PluginRuntimeHost.performReload skips >8 MiB binary assets from memory capture while still hashing them into aggregateDigest', async () => {
    const ecoDir = makeTempDir('gv-plugin-assets-eco-');
    const trustPath = join(ecoDir, 'trust.json');
    const ws = makeTempDir('gv-plugin-assets-ws-');
    try {
      const { installDir } = installSyntheticPluginBundle({
        ecosystemDir: ecoDir,
        trustStorePath: trustPath,
        id: 'asset-heavy-plugin',
        trustTier: 'limited',
        capabilities: {
          runtime: ['register.tool'],
          tools: ['asset_ping'],
        },
        files: {
          'manifest.json': JSON.stringify({
            name: 'asset-heavy-plugin',
            version: '1.0.0',
            description: 'Asset heavy test plugin',
            main: 'index.js',
          }),
          'index.js': `
            exports.activate = function(api) {
              api.registerTool('asset_ping', {
                description: 'Ping from asset-heavy plugin',
                riskClass: 'read',
                type: 'object',
                properties: {}
              }, async function() { return 'pong'; });
            };
          `,
        },
      });

      // Add >8 MiB of binary assets sorting alphabetically BEFORE goodvibes-bundle.json, index.js, and manifest.json
      const assetsDir = join(installDir, 'assets');
      mkdirSync(assetsDir, { recursive: true });
      const twoMiB = Buffer.alloc(2 * 1024 * 1024, 0x89);
      for (let i = 1; i <= 5; i += 1) {
        writeFileSync(join(assetsDir, `0${i}-banner.png`), twoMiB);
      }

      // Re-bind trust to include the new binary assets in aggregateDigest
      const trustStore = new PluginTrustStore(trustPath);
      trustStore.setTrust('asset-heavy-plugin', 'limited', {
        pluginDir: installDir,
        mainFile: 'index.js',
        kind: 'plugin',
      });

      const registeredTools: string[] = [];
      const host = new PluginRuntimeHost({
        ecosystemDir: ecoDir,
        trustStorePath: trustPath,
        workspaceRoot: ws,
        callbacks: {
          registerTool: (t) => { registeredTools.push(t.name); },
        },
      });
      try {
        const statuses = await host.reload();
        const st = statuses.find((s) => s.id === 'asset-heavy-plugin');
        expect(st?.state).toBe('active');
        expect(registeredTools).toContain('asset_ping');

        // Tampering a single byte of an uncaptured binary asset MUST still fail content-bound trust!
        const tampered = Buffer.from(twoMiB);
        tampered[0] = 0x00;
        writeFileSync(join(assetsDir, '01-banner.png'), tampered);

        const reloaded = await host.reload();
        const afterTamper = reloaded.find((s) => s.id === 'asset-heavy-plugin');
        expect(afterTamper?.state).toBe('quarantined');
        expect(afterTamper?.reason).toBe('tampered_files');
      } finally {
        await host.dispose();
      }
    } finally {
      rmSync(ecoDir, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
