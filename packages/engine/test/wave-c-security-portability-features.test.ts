// Proves: macOS Seatbelt defaults to denying $HOME reads, uses a private TMPDIR, and Classic mode honors egressAllowlist.
// Red when: Seatbelt leaves arbitrary $HOME files readable, shares host /tmp, or Classic mode ignores owner egressAllowlist.
// Proves: Vector search falls back to pure-TypeScript cosine similarity when native sqlite-vec cannot load.
// Red when: SqliteVecPlatformUnsupportedError leaves semantic memory or code index search non-functional.
// Proves: Limited plugins run inside QuickJS-WASM isolation without host fs or process access while trusted plugins keep full access.
// Red when: Limited plugins execute in-process with ambient Node/Bun globals or fail to register capability-gated tools.
// Proves: Online Jev drift monitor reports ECE, Brier score, rolling accuracy drops, and model-alias version shifts.
// Red when: Calibration degradation or silent alias model changes fail to surface structured drift alerts.
// Proves: Operator MCP server negotiates 2026-07-28 and serves workspace prompts and read-only resources alongside tools.
// Red when: 2026-07-28 clients are downgraded or prompts/resources requests fail with method-not-found.
// Proves: Wave C prompt-cache warming, lean codemode-first tool profile, OSC 7577, Mermaid rendering, custom self-update, plugin changelogs, and OTLP metrics work end-to-end.
// Red when: Cache warming ignores idle or budget ceilings, codemode-first leaks secondary tool schemas, OSC 7577/Mermaid/self-update/changelog/OTLP-metrics break contract.

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSeatbeltProfile,
  resolveExecSandboxPlan,
  type ExecSandboxConfig,
} from '../platform/src/platform/tools/exec/sandbox.js';
import {
  SqliteVecPlatformUnsupportedError,
  decodeEmbeddingBlob,
  encodeEmbeddingBlob,
  topKCosineSearch,
} from '../platform/src/platform/state/sqlite-vec-loader.js';
import { SqliteVecMemoryIndex } from '../platform/src/platform/state/memory-vector-store.js';
import { CodeIndexStore } from '../platform/src/platform/state/code-index-store.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import {
  MemoryEmbeddingProviderRegistry,
} from '../platform/src/platform/state/memory-embeddings.js';
import { loadLimitedPluginInSandbox } from '../platform/src/platform/plugins/sandbox-worker.js';
import {
  computeBrierScore,
  computeExpectedCalibrationError,
  computeStatisticalDrift,
  fixtureCheck,
  isoTime,
  type AnsweredEntry,
  type DecisionId,
} from '@goodvibes/judgment';
import {
  OperatorMcpServer,
  createWorkspaceMcpPromptProvider,
  createWorkspaceMcpResourceProvider,
  type OperatorMcpToolSet,
} from '../platform/src/platform/mcp/server/index.js';
import {
  MAX_PROMPT_CACHE_WARM_IDLE_MINUTES,
  PromptCacheWarmer,
  computeStablePromptCacheKey,
  normalizePromptCacheWarmingSettings,
} from '../platform/src/platform/providers/prompt-cache-warming.js';
import { buildCompatChatRequest } from '../platform/src/platform/providers/openai-compat.js';
import { getCacheCapability } from '../platform/src/platform/providers/cache-capability.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import {
  buildOsc7577ClearSequence,
  buildOsc7577ResumeSequence,
  createTerminalLifecycle,
} from '../terminal-shell/src/terminal-lifecycle.js';
import { renderMermaidAscii, renderMermaidBlock } from '../terminal-shell/src/renderer/mermaid.js';
import { renderMarkdown } from '../terminal-shell/src/renderer/markdown.js';
import { resolveCustomSelfUpdateCommand } from '../platform/src/platform/runtime/self-update.js';
import { tryRunCustomSelfUpdateCommand } from '../terminal-shell/src/release-update-preflight.js';
import { formatPluginUpdateChangelog } from '../terminal-shell/src/plugin-git-install.js';
import {
  buildOtlpMetricsDocumentFromSpans,
  deriveOtlpMetricsEndpoint,
} from '../platform/src/platform/runtime/telemetry/exporters/otlp.js';
import { SpanKind, SpanStatusCode, type ReadableSpan } from '../platform/src/platform/runtime/telemetry/types.js';

describe('Wave C security, portability, judgment, MCP, and late-2026 features', () => {
  test('Seatbelt default-denies $HOME with private TMPDIR and Classic mode honors egressAllowlist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-c-seatbelt-'));
    const home = join(dir, 'home');
    const workspace = join(dir, 'workspace');
    const privateTmp = join(dir, 'private-tmp');
    mkdirSync(join(home, '.cargo', 'bin'), { recursive: true });
    mkdirSync(join(home, '.ssh'), { recursive: true });
    mkdirSync(join(home, 'Documents'), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(privateTmp, { recursive: true });

    try {
      const profile = buildSeatbeltProfile({
        workspaceDir: workspace,
        maskHomeDir: home,
        networkEnabled: false,
        privateTmpDir: privateTmp,
        writableExtras: [],
      });

      // Default-deny entire $HOME before re-allowing exact toolchain/cache subpaths
      expect(profile).toContain(`(deny file-read* (subpath "${home}"))`);
      expect(profile).toContain(`(allow file-read* (subpath "${join(home, '.cargo', 'bin')}"))`);
      // Secret & personal macOS paths remain denied
      expect(profile).toContain(`(deny file-read* (subpath "${join(home, '.ssh')}"))`);
      expect(profile).toContain(`(deny file-write* (subpath "${join(home, '.ssh')}"))`);
      expect(profile).toContain(`(deny file-read* (subpath "${join(home, 'Documents')}"))`);
      expect(profile).toContain(`(deny file-read* (subpath "${join(home, 'Library/Keychains')}"))`);
      // Private per-command TMPDIR is writable, while shared /tmp is not granted blanket write access
      expect(profile).toContain(`(allow file-read* (subpath "${privateTmp}"))`);
      expect(profile).toContain(`(allow file-write* (subpath "${privateTmp}"))`);
      expect(profile).not.toContain('(allow file-write* (subpath "/tmp")');

      // Classic mode (provenance: 'classic', needsNetwork: null) honors owner egressAllowlist
      const cfg: ExecSandboxConfig = {
        enabled: true,
        egressAllowlist: ['curl'],
        workspaceWritable: [],
      };
      const seatbeltAvail = {
        available: true,
        backend: 'seatbelt' as const,
        seatbeltPath: '/usr/bin/sandbox-exec',
        reason: 'macOS Seatbelt ready',
        networkIsolationGuaranteed: true,
      };
      const classicAllowed = resolveExecSandboxPlan({
        command: 'curl https://api.example.com/status',
        workspaceDir: workspace,
        cwd: workspace,
        homeDir: home,
        featureEnabled: true,
        config: cfg,
        needs: { needsNetwork: null, needsPrivilege: null, provenance: 'classic' },
        availability: seatbeltAvail,
      });
      expect(classicAllowed.sandboxed).toBe(true);
      expect(classicAllowed.network).toBe('enabled');
      expect(classicAllowed.homeMasked).toBe(true);
      expect(classicAllowed.boundary).toContain('$HOME default-deny');

      // Explicit Jev needsNetwork: false still stays network-closed even if allowlisted
      const jevDenied = resolveExecSandboxPlan({
        command: 'curl https://api.example.com/status',
        workspaceDir: workspace,
        cwd: workspace,
        homeDir: home,
        featureEnabled: true,
        config: cfg,
        needs: { needsNetwork: false, needsPrivilege: false },
        availability: seatbeltAvail,
      });
      expect(jevDenied.sandboxed).toBe(true);
      expect(jevDenied.network).toBe('disabled');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pure-TS cosine fallback keeps memory and code-index vector search alive when sqlite-vec is unsupported', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-c-vec-'));
    try {
      // Codec & top-K math sanity
      const blob = encodeEmbeddingBlob([1, 0, 0]);
      const decoded = decodeEmbeddingBlob(blob);
      expect(decoded?.length).toBe(3);
      const ranked = topKCosineSearch(
        new Float32Array([1, 0, 0]),
        [
          { item: 'orthogonal', embedding: new Float32Array([0, 1, 0]) },
          { item: 'identical', embedding: new Float32Array([1, 0, 0]) },
        ],
        2,
      );
      expect(ranked[0]?.item).toBe('identical');
      expect(ranked[0]?.similarity).toBeCloseTo(1, 5);

      const configManager = new ConfigManager({ workingDir: dir, homeDir: dir, surfaceRoot: 'goodvibes' });
      const embeddings = new MemoryEmbeddingProviderRegistry({ configManager });
      const rejectNativeVec = () => {
        throw new SqliteVecPlatformUnsupportedError('Apple SQLite omits loadExtension');
      };

      // SqliteVecMemoryIndex fallback when loader throws SqliteVecPlatformUnsupportedError
      const memIndex = new SqliteVecMemoryIndex(
        join(dir, 'mem.sqlite'),
        64,
        embeddings,
        undefined,
        rejectNativeVec,
      );
      await memIndex.init();
      const now = Date.now();
      memIndex.upsert({
        id: 'mem-a',
        cls: 'decision',
        scope: 'project',
        summary: 'Default-deny home reads with private TMPDIR on macOS Seatbelt sandbox',
        tags: ['seatbelt', 'macos', 'sandbox'],
        provenance: [],
        reviewState: 'fresh',
        confidence: 90,
        createdAt: now,
        updatedAt: now,
      });
      memIndex.upsert({
        id: 'mem-b',
        cls: 'decision',
        scope: 'project',
        summary: 'Sourdough fermentation and oven temperatures for pastry baking',
        tags: ['bread', 'oven', 'cooking'],
        provenance: [],
        reviewState: 'fresh',
        confidence: 90,
        createdAt: now,
        updatedAt: now,
      });
      expect(memIndex.stats().error).toBeUndefined();
      const memHits = await memIndex.search('macOS Seatbelt sandbox TMPDIR', { limit: 1 });
      expect(memHits[0]?.id).toBe('mem-a');
      expect(memIndex.stats().backend).toBe('pure-ts-cosine');
      expect(memIndex.stats().platformLimitReason).toContain('pure-TS cosine');
      memIndex.close();

      // CodeIndexStore fallback when loader throws SqliteVecPlatformUnsupportedError
      const repoRoot = join(dir, 'repo');
      mkdirSync(join(repoRoot, 'src'), { recursive: true });
      writeFileSync(
        join(repoRoot, 'src', 'seatbelt.ts'),
        'export function buildSeatbeltSandboxProfile(home: string) { return home; }\n',
        'utf-8',
      );
      writeFileSync(
        join(repoRoot, 'src', 'recipe.ts'),
        'export function bakeSourdoughLoaf(temp: number) { return temp * 2; }\n',
        'utf-8',
      );
      const codeStore = new CodeIndexStore(repoRoot, join(dir, 'code.sqlite'), embeddings, {
        loadVectorExtension: rejectNativeVec,
      });
      await codeStore.init();
      await codeStore.buildFull();
      const codeHits = await codeStore.search('buildSeatbeltSandboxProfile', { limit: 2 });
      expect(codeHits.length).toBeGreaterThan(0);
      expect(codeHits[0]?.chunk.path).toBe('src/seatbelt.ts');
      expect(codeStore.stats().backend).toBe('pure-ts-cosine');
      codeStore.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('limited plugins run in QuickJS-WASM without ambient process/fs globals and register gated tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-c-plugin-'));
    const entryPath = join(dir, 'index.ts');
    writeFileSync(
      entryPath,
      [
        'export function init(api: any) {',
        '  const hasProcess = typeof (globalThis as any).process !== "undefined";',
        '  const hasBun = typeof (globalThis as any).Bun !== "undefined";',
        '  api.registerTool(',
        '    "sandbox_probe",',
        '    { description: "Reports isolation posture", parameters: { type: "object", properties: { echo: { type: "string" } } } },',
        '    (args: { echo?: string }) => ({',
        '      success: true,',
        '      output: JSON.stringify({ hasProcess, hasBun, echo: args.echo ?? "" }),',
        '    }),',
        '  );',
        '}',
      ].join('\n'),
      'utf-8',
    );

    try {
      const registeredTools: Array<{ readonly name: string; readonly execute: (args: Record<string, unknown>) => Promise<{ success: boolean; output?: string }> }> = [];
      const handle = await loadLimitedPluginInSandbox(entryPath);
      await handle.entry.init({
        registerTool: (name, _schema, handler) => {
          registeredTools.push({
            name,
            execute: (args) => handler(args),
          });
        },
        registerCommand: () => {},
        registerProvider: async () => {},
        registerProviderInstance: () => {},
        registerVirtualModel: () => () => {},
        registerHook: () => () => {},
        registerPanel: () => () => {},
        registerGatewayMethod: () => {},
        registerChannelPlugin: () => {},
        registerDeliveryStrategy: () => {},
        registerMemoryEmbeddingProvider: () => {},
        registerVoiceProvider: () => {},
        registerMediaProvider: () => {},
        registerWebSearchProvider: () => {},
        onEvent: () => () => {},
        getConfig: () => undefined,
        log: () => {},
        ui: {
          notify: () => {},
          setStatus: () => {},
          setWidget: () => {},
          select: async () => null,
          confirm: async () => false,
          input: async () => null,
        },
      });

      expect(registeredTools.map((t) => t.name)).toEqual(['sandbox_probe']);
      const res = await registeredTools[0]!.execute({ echo: 'hello' });
      expect(res.success).toBe(true);
      const parsed = JSON.parse(res.output ?? '{}') as { hasProcess: boolean; hasBun: boolean; echo: string };
      expect(parsed).toEqual({ hasProcess: false, hasBun: false, echo: 'hello' });
      handle.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('online Jev drift monitor detects high ECE, Brier score, accuracy drop, and model-alias version shifts', () => {
    const mkEntry = (idx: number, model: string, correct: boolean, signal: number): AnsweredEntry => ({
      id: `dec-${idx}` as DecisionId,
      at: isoTime(new Date(Date.UTC(2026, 10, 1, 0, idx))),
      context: { battery: 'exec-safety', site: 'exec' },
      requestedModel: 'jev-latest',
      model,
      questions: [],
      answers: {},
      usage: { inputTokens: 20, outputTokens: 5 },
      latencyMs: 12,
      requestId: `req-${idx}`,
      status: 'answered',
      notes: [
        {
          kind: 'truth',
          truth: {
            source: 'owner',
            checks: [fixtureCheck(`f-${idx}`, 'allow', 'yes', correct ? 'yes' : 'no', signal, 'act')],
          },
        },
      ],
    });

    // Earlier half accurate on v1, recent half miscalibrated on v2 (high confidence 0.95 but wrong)
    const entries: AnsweredEntry[] = [
      mkEntry(1, 'jev-2026-10-01', true, 0.95),
      mkEntry(2, 'jev-2026-10-01', true, 0.95),
      mkEntry(3, 'jev-2026-10-01', true, 0.95),
      mkEntry(4, 'jev-2026-11-15', false, 0.95),
      mkEntry(5, 'jev-2026-11-15', false, 0.95),
      mkEntry(6, 'jev-2026-11-15', false, 0.95),
    ];

    const checks = entries.flatMap((e) => (e.notes[0]?.kind === 'truth' ? e.notes[0].truth.checks : []));
    expect(computeExpectedCalibrationError(checks)).toBeGreaterThan(0.4);
    expect(computeBrierScore(checks)).toBeGreaterThan(0.4);

    const report = computeStatisticalDrift(entries, {
      accuracyFloors: new Map([['exec-safety', 0.85]]),
      expectedModels: ['jev-2026-10-01'],
    });
    expect(report.drifted).toBe(true);
    const kinds = new Set(report.findings.map((f) => f.kind));
    expect(kinds.has('model-alias-shift')).toBe(true);
    expect(kinds.has('accuracy-below-floor')).toBe(true);
    expect(kinds.has('rolling-accuracy-drop')).toBe(true);
    expect(kinds.has('ece-high')).toBe(true);
    expect(kinds.has('brier-high')).toBe(true);
  });

  test('OperatorMcpServer negotiates 2026-07-28 and serves workspace prompts and read-only resources', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-c-mcp-'));
    const home = join(dir, 'home');
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, '.goodvibes', 'templates'), { recursive: true });
    mkdirSync(join(home, '.agents', 'skills', 'code-review'), { recursive: true });
    writeFileSync(
      join(workspace, '.goodvibes', 'templates', 'deploy.md'),
      '---\ndescription: Deploy checklist\n---\nDeploy {{env}} now.',
      'utf-8',
    );
    writeFileSync(
      join(home, '.agents', 'skills', 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: Thorough code review\n---\nInspect edge cases carefully.',
      'utf-8',
    );
    writeFileSync(join(workspace, 'README.md'), '# Sample Workspace\n', 'utf-8');

    try {
      const emptyToolSet: OperatorMcpToolSet = { tools: [], methodIdByToolName: new Map() };
      const server = new OperatorMcpServer({
        toolSet: emptyToolSet,
        invoke: () => ({ ok: true }),
        prompts: createWorkspaceMcpPromptProvider({ workingDirectory: workspace, homeDirectory: home }),
        resources: createWorkspaceMcpResourceProvider({ workingDirectory: workspace }),
      });

      const init = await server.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2026-07-28' },
      });
      const initResult = init?.result as { protocolVersion: string; capabilities: Record<string, unknown> };
      expect(initResult.protocolVersion).toBe('2026-07-28');
      expect(initResult.capabilities.prompts).toBeDefined();
      expect(initResult.capabilities.resources).toBeDefined();

      const promptList = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'prompts/list' });
      const prompts = (promptList?.result as { prompts: Array<{ name: string }> }).prompts;
      expect(prompts.map((p) => p.name)).toContain('template:deploy');
      expect(prompts.map((p) => p.name)).toContain('skill:code-review');

      const promptGet = await server.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'prompts/get',
        params: { name: 'template:deploy', arguments: { env: 'staging' } },
      });
      const messages = (promptGet?.result as { messages: Array<{ content: { text: string } }> }).messages;
      expect(messages[0]?.content.text).toContain('Deploy staging now.');

      const resList = await server.handleRequest({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
      const resources = (resList?.result as { resources: Array<{ uri: string }> }).resources;
      expect(resources.map((r) => r.uri)).toContain('goodvibes://workspace/README.md');

      const resRead = await server.handleRequest({
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: 'goodvibes://workspace/README.md' },
      });
      const contents = (resRead?.result as { contents: Array<{ text: string }> }).contents;
      expect(contents[0]?.text).toContain('# Sample Workspace');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prompt cache stability, budget-capped warmer, codemode-first profile, OSC 7577, Mermaid, self-update, changelogs, and OTLP metrics', async () => {
    // 1. Prompt cache key is stable across reasoning effort changes + Copilot capability registered
    expect(getCacheCapability('github-copilot').type).toBe('explicit');
    const reqLow = buildCompatChatRequest(
      { name: 'github-copilot', reasoningFormat: 'reasoning-effort', cacheCapability: getCacheCapability('github-copilot'), enablePromptCacheKey: true },
      { messages: [{ role: 'user', content: 'hi' }], systemPrompt: 'You are helpful.', reasoningEffort: 'low' },
      'gpt-6',
    );
    const reqHigh = buildCompatChatRequest(
      { name: 'github-copilot', reasoningFormat: 'reasoning-effort', cacheCapability: getCacheCapability('github-copilot'), enablePromptCacheKey: true },
      { messages: [{ role: 'user', content: 'hi' }], systemPrompt: 'You are helpful.', reasoningEffort: 'high' },
      'gpt-6',
    );
    expect(reqLow.body['prompt_cache_key']).toBe(computeStablePromptCacheKey('github-copilot', 'gpt-6', 'You are helpful.'));
    expect(reqLow.body['prompt_cache_key']).toBe(reqHigh.body['prompt_cache_key']);

    // 2. Idle prompt-cache warmer enforces opt-in, 30m hard ceiling, and budgetAlertUsd cap
    expect(normalizePromptCacheWarmingSettings({ enabled: true, maxIdleWindowMinutes: 120 }).maxIdleWindowMinutes)
      .toBe(MAX_PROMPT_CACHE_WARM_IDLE_MINUTES);
    let nowMs = 1_000_000;
    let spendUsd = 0.25;
    let enabled = false;
    let warmCalls = 0;
    const warmer = new PromptCacheWarmer({
      getSettings: () => ({ enabled, maxIdleWindowMinutes: 10, intervalMinutes: 4 }),
      getSessionSpendUsd: () => spendUsd,
      getBudgetAlertUsd: () => 1.0,
      sendWarmPing: async () => { warmCalls += 1; },
      now: () => nowMs,
    });
    expect((await warmer.tick()).reason).toBe('disabled');
    enabled = true;
    expect((await warmer.tick()).sent).toBe(true);
    expect(warmCalls).toBe(1);
    spendUsd = 1.0;
    expect((await warmer.tick()).reason).toBe('budget-exceeded');
    spendUsd = 0.25;
    nowMs += 11 * 60_000;
    expect((await warmer.tick()).reason).toBe('idle-window-expired');
    warmer.dispose();

    // 3. Lean codemode-first tool profile drops secondary schemas while retaining core + codemode + tool_schema
    const registry = new ToolRegistry();
    const mkTool = (name: string, core = false) => ({
      definition: { name, description: `Tool ${name}`, parameters: { type: 'object', properties: {} }, core },
      execute: async () => ({ callId: 'c', success: true, output: 'ok' }),
    });
    registry.register(mkTool('codemode', true));
    registry.register(mkTool('read', true));
    registry.register(mkTool('exec', true));
    registry.register(mkTool('custom_secondary_1', false));
    registry.register(mkTool('custom_secondary_2', false));
    const fullDefs = registry.getModelToolDefinitions('full').map((d) => d.name);
    const leanDefs = registry.getModelToolDefinitions('codemode-first').map((d) => d.name);
    expect(fullDefs).toContain('custom_secondary_1');
    expect(leanDefs).toContain('codemode');
    expect(leanDefs).toContain('read');
    expect(leanDefs).toContain('tool_schema');
    expect(leanDefs).not.toContain('custom_secondary_1');
    expect(leanDefs).not.toContain('custom_secondary_2');

    // 4. OSC 7577 terminal resume sequence emitted on enter and cleared on exit
    const osc = buildOsc7577ResumeSequence(['goodvibes', '--working-dir', '/tmp/my proj', '--resume', 'sess-1']);
    expect(osc).toBe("\x1b]7577;goodvibes --working-dir '/tmp/my proj' --resume sess-1\x07");
    let termOut = '';
    const lifecycle = createTerminalLifecycle({
      write: (chunk) => { termOut += chunk; },
      noAltScreen: false,
      getResumeArgv: () => ['goodvibes', '--resume', 'sess-1'],
    });
    lifecycle.enterTerminal();
    expect(termOut).toContain('\x1b]7577;goodvibes --resume sess-1\x07');
    lifecycle.restoreTerminal();
    expect(termOut).toContain(buildOsc7577ClearSequence());

    // 5. Native terminal Mermaid rendering + graceful fallback
    const flow = renderMermaidAscii('flowchart TD\nA[Input] --> B[Gate]\nclick A "https://example.com/input"', 80);
    expect(flow?.kind).toBe('flowchart');
    expect(flow?.lines.join('\n')).toContain('Input');
    expect(flow?.links.get('A')).toBe('https://example.com/input');
    const pie = renderMermaidAscii('pie\ntitle Tokens\n"Cached": 80\n"Fresh": 20', 80);
    expect(pie?.kind).toBe('pie');
    expect(pie?.lines.join('\n')).toContain('80.0%');
    expect(renderMermaidAscii('gantt\ntitle Unsupported', 80)).toBeNull();
    expect(renderMermaidBlock(['stateDiagram-v2', '[*] --> Ready'], 80)?.length).toBeGreaterThan(0);
    expect(renderMarkdown('```mermaid\nsequenceDiagram\nA->>B: ping\n```', 80).length).toBeGreaterThan(0);

    // 6. GOODVIBES_SELF_UPDATE_COMMAND parser & runner
    expect(resolveCustomSelfUpdateCommand({ GOODVIBES_SELF_UPDATE_COMMAND: '["nix","profile","upgrade","goodvibes"]' }))
      .toEqual(['nix', 'profile', 'upgrade', 'goodvibes']);
    expect(() => resolveCustomSelfUpdateCommand({ GOODVIBES_SELF_UPDATE_COMMAND: 'brew upgrade && rm -rf /' })).toThrow();
    const prints: string[] = [];
    const customOutcome = tryRunCustomSelfUpdateCommand({
      env: { GOODVIBES_SELF_UPDATE_COMMAND: 'brew upgrade goodvibes' },
      print: (line) => prints.push(line),
      runCommand: (cmd, args) => ({ status: 0, stdout: `ran ${cmd} ${args.join(' ')}` }),
    });
    expect(customOutcome.handled).toBe(true);
    expect(customOutcome.ok).toBe(true);
    expect(prints.join('\n')).toContain('ran brew upgrade goodvibes');

    // 7. Plugin update changelog formatting
    const changelogLines = formatPluginUpdateChangelog('demo-plugin', {
      previousVersion: '1.0.0',
      nextVersion: '1.1.0',
      commits: ['abc1234 Fix parser edge case'],
    });
    expect(changelogLines.join('\n')).toContain('v1.0.0 -> v1.1.0');
    expect(changelogLines.join('\n')).toContain('abc1234 Fix parser edge case');

    // 8. OTLP v1/metrics derivation & document builder
    expect(deriveOtlpMetricsEndpoint('http://localhost:4318/v1/traces')).toBe('http://localhost:4318/v1/metrics');
    expect(deriveOtlpMetricsEndpoint('http://localhost:4318')).toBe('http://localhost:4318/v1/metrics');
    const sampleSpans: ReadableSpan[] = [
      {
        name: 'llm.chat',
        kind: SpanKind.CLIENT,
        spanContext: { traceId: 't1', spanId: 's1', isValid: true },
        startTimeMs: 1000,
        endTimeMs: 1250,
        durationMs: 250,
        attributes: {
          'gen_ai.system': 'anthropic',
          'gen_ai.request.model': 'claude-sonnet-4-6',
          'gen_ai.usage.input_tokens': 1200,
          'gen_ai.usage.output_tokens': 300,
          'goodvibes.cost_usd': 0.012,
        },
        events: [],
        status: { code: SpanStatusCode.OK },
        instrumentationScope: 'goodvibes-platform',
      },
      {
        name: 'tool.exec',
        kind: SpanKind.INTERNAL,
        spanContext: { traceId: 't1', spanId: 's2', isValid: true },
        startTimeMs: 1260,
        endTimeMs: 1300,
        durationMs: 40,
        attributes: { 'tool.name': 'read' },
        events: [],
        status: { code: SpanStatusCode.OK },
        instrumentationScope: 'goodvibes-platform',
      },
    ];
    const metricsDoc = buildOtlpMetricsDocumentFromSpans(sampleSpans);
    const metricNames = (metricsDoc.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? []).map((m) => m.name);
    expect(metricNames).toContain('gen_ai.client.token.usage');
    expect(metricNames).toContain('goodvibes.cost.usd');
    expect(metricNames).toContain('goodvibes.turn.duration_ms');
    expect(metricNames).toContain('goodvibes.tool.calls');
  });
});
