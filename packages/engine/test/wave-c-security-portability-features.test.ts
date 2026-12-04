// Proves: macOS Seatbelt defaults to denying $HOME reads, uses a private TMPDIR, and Classic mode honors egressAllowlist.
// Red when: Seatbelt leaves arbitrary $HOME files readable, shares host /tmp, or Classic mode ignores owner egressAllowlist.
// Proves: Vector search falls back to pure-TypeScript cosine similarity when native sqlite-vec cannot load.
// Red when: SqliteVecPlatformUnsupportedError leaves semantic memory or code index search non-functional.
// Proves: Limited plugins run inside QuickJS-WASM isolation without host fs or process access while trusted plugins keep full access.
// Red when: Limited plugins execute in-process with ambient Node/Bun globals or fail to register capability-gated tools.
// Proves: Online Jev drift monitor reports ECE, Brier score, rolling accuracy drops, model-alias version shifts, timezone-offset ordering, calibration-site SQLite exclusion, and deduplicated re-arming alerts.
// Red when: Calibration degradation, timezone-offset ordering, SqliteDecisionLog excludeSite filtering, monitor deduplication/re-arming, or silent alias model changes fail.
// Proves: Operator MCP server negotiates 2026-07-28 and serves workspace prompts and read-only resources alongside tools.
// Red when: 2026-07-28 clients are downgraded or prompts/resources requests fail with method-not-found.
// Proves: Wave C prompt-cache warming, lean codemode-first tool profile, OSC 7577, Mermaid rendering, custom self-update, plugin changelogs, and OTLP metrics work end-to-end.
// Red when: Cache warming ignores idle or budget ceilings, codemode-first leaks secondary tool schemas, OSC 7577/Mermaid/self-update/changelog/OTLP-metrics break contract.
// Proves: QuickJS-WASM limited plugins bundle relative TS modules, reject macro imports before VM boot, resolve async init/tools/hooks/ui prompts with writable args, recover cleanly from unsettled Promises, preserve hook options, drive panels and events, and pass through PluginTierRefusalError.
// Red when: Limited plugins allow macro imports, poison QuickJS on unsettled Promises, break async ui.confirm/ui.input or strict-mode arg mutation, fail on relative TS imports or Promises, drop matcher or once options, break registerPanel or onEvent, or swallow PluginTierRefusalError.
// Proves: Seatbelt SBPL emits file-read-metadata, puts sensitive denies last, canonicalizes symlinked TMPDIR, carves out Documents/writableExtras and .goodvibes worktrees, denies writes on deeper read-only home binds, and blocks unavailable or wildcard egress.
// Red when: Seatbelt rules misorder denies before allows, leak symlinked paths, block Documents workspaces or writableExtras, clobber .goodvibes worktree carve-outs, leave deeper read-only home binds writable, or enable network on unavailable provenance or wildcard egressAllowlist.
// Proves: Pure-TS vector fallback supports authorized code snapshots, schema validation, backend-switch reconciliation, and malformed or non-finite BLOB safety.
// Red when: Authorized snapshots query missing vec0 tables, schema rejects pure-ts-cosine, backend switches return empty hits, or malformed or Infinity/NaN BLOBs throw or yield NaN scores.
// Proves: Mermaid emits Cell.link hyperlinks through Compositor as OSC 8, handles CJK chained edges and long inline arrows linearly, strips 8-bit C1 controls, and rejects narrow viewports.
// Red when: Compositor omits OSC 8 escape sequences for Mermaid click directives, chained CJK edges or long inline arrows fail, 8-bit C1 controls survive renderMermaidBlock, or sub-20 width renders broken ASCII.
// Proves: Real startLlmSpan/endLlmSpan and DomainBridge LLM_RESPONSE_RECEIVED telemetry drive OTLP v1/metrics without double-counting parent turn spans and otlpFromEnvironment enables /v1/metrics export.
// Red when: Real llm.tokens.* or costUsdCents domain-bridge spans are dropped or double-counted with turn spans, cost_usd or BigInt timestamps break, or OTEL_EXPORTER_OTLP_ENDPOINT skips /v1/metrics.
// Proves: Real Orchestrator PromptCacheWarmer reads live usage and priced costUsd, preserves paused across reset, avoids duplicate user turns after trailing tool messages, AnthropicCompat skips empty-text cache_control, MCP blocks symlinks and process.cwd fallback, OSC 7577 quotes metacharacters, and async self-update succeeds.
// Red when: Orchestrator warmer misses priced costUsd, live usage replacement, preservePaused, or trailing tool turns; AnthropicCompat caches empty blocks; MCP leaks symlinks or chdir cwd files; OSC 7577 leaks shell metacharacters; or async self-update fails.

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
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
import {
  MEMORY_VECTOR_DIMS,
  MEMORY_VECTOR_SCHEMA_VERSION,
  SqliteVecMemoryIndex,
} from '../platform/src/platform/state/memory-vector-store.js';
import { CodeIndexStore } from '../platform/src/platform/state/code-index-store.js';
import {
  CODE_INDEX_SCHEMA_VERSION,
  VECTOR_BACKEND_META_KEY,
  createCodeIndexSchema,
  getCodeIndexMeta,
  setCodeIndexMeta,
} from '../platform/src/platform/state/code-index-db.js';
import { prepareAuthorizedCodeSnapshots } from '../platform/src/platform/state/code-index-authorized.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import {
  MemoryEmbeddingProviderRegistry,
  type MemoryEmbeddingProvider,
} from '../platform/src/platform/state/memory-embeddings.js';
import { MEMORY_VECTOR_STATS_SCHEMA } from '../platform/src/platform/control-plane/operator-contract-schemas-runtime.js';
import { validateInvocationInput } from '../platform/src/platform/control-plane/invoke-input-validation.js';
import type { GatewayMethodDescriptor } from '../platform/src/platform/control-plane/method-catalog-shared.js';
import { loadLimitedPluginInSandbox } from '../platform/src/platform/plugins/sandbox-worker.js';
import { PluginTierRefusalError, type PluginAPI, type PluginPanelDefinition } from '../platform/src/platform/plugins/api.js';
import { createHookDispatcher, firePreInputHook, type HookDefinition } from '../platform/src/platform/hooks/index.js';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import { Orchestrator } from '../platform/src/platform/core/orchestrator.js';
import { prepareConfiguredProjectContext } from '../platform/src/platform/knowledge/project-planning/configured-project.js';
import { emitLlmRequestStarted, emitLlmResponseReceived } from '../platform/src/platform/runtime/emitters/turn.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { startStatisticalDriftMonitor } from '../platform/src/platform/runtime/judgment-services.js';
import { composeRuntimeServices } from '../platform/src/platform/runtime/services.js';
import { createRuntimeStore } from '../platform/src/platform/runtime/store/index.js';
import {
  CALIBRATION_SITE,
  SqliteDecisionLog,
  computeBrierScore,
  computeExpectedCalibrationError,
  computeStatisticalDrift,
  fixtureCheck,
  isoTime,
  type AnsweredEntry,
  type DecisionId,
  type IsoTime,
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
import { AnthropicCompatProvider } from '../platform/src/platform/providers/anthropic-compat.js';
import { buildCompatChatRequest } from '../platform/src/platform/providers/openai-compat.js';
import { getCacheCapability } from '../platform/src/platform/providers/cache-capability.js';
import type { ChatRequest, LLMProvider } from '../platform/src/platform/providers/interface.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import { createEmptyLine } from '../platform/src/platform/types/grid.js';
import {
  buildOsc7577ClearSequence,
  buildOsc7577ResumeSequence,
  createTerminalLifecycle,
} from '../terminal-shell/src/terminal-lifecycle.js';
import { Compositor } from '../terminal-shell/src/renderer/compositor.js';
import { renderMermaidAscii, renderMermaidBlock } from '../terminal-shell/src/renderer/mermaid.js';
import { renderMarkdown } from '../terminal-shell/src/renderer/markdown.js';
import {
  resolveCustomSelfUpdateCommand,
  tryRunCustomSelfUpdateCommandAsync,
} from '../platform/src/platform/runtime/self-update.js';
import { tryRunCustomSelfUpdateCommand } from '../terminal-shell/src/release-update-preflight.js';
import { formatPluginUpdateChangelog } from '../terminal-shell/src/plugin-git-install.js';
import {
  buildOtlpMetricsDocumentFromSpans,
  deriveOtlpMetricsEndpoint,
  type OtlpMetricsDocument,
} from '../platform/src/platform/runtime/telemetry/exporters/otlp.js';
import { DomainBridge } from '../platform/src/platform/runtime/telemetry/instrumentation/domain-bridge.js';
import {
  createTelemetryProvider,
  endLlmSpan,
  endTurnSpan,
  startLlmSpan,
  startTurnSpan,
} from '../platform/src/platform/runtime/telemetry/index.js';
import { SpanKind, SpanStatusCode, type ReadableSpan, type SpanExporter } from '../platform/src/platform/runtime/telemetry/types.js';
import { seedBenchmarkCache } from './_helpers/benchmark-cache.ts';

function deterministicSemanticVector(text: string, dims: number): Float32Array {
  const vec = new Float32Array(dims);
  const words = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  for (const word of words) {
    let hash = 2166136261;
    for (let i = 0; i < word.length; i++) {
      hash ^= word.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const idx = Math.abs(hash) % dims;
    vec[idx] = (vec[idx] ?? 0) + 1;
  }
  let normSq = 0;
  for (let i = 0; i < dims; i++) normSq += vec[i]! * vec[i]!;
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < dims; i++) vec[i] = vec[i]! * inv;
  } else {
    vec[0] = 1;
  }
  return vec;
}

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

      const configManager = new ConfigManager({ workingDir: dir, homeDir: dir, surfaceRoot: 'goodvibes', ownsDaemonTier: true });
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

    // Timezone-offset chronological sorting: earlier UTC instants written with +02:00 (lexically later)
    // vs later UTC instants written with -05:00 (lexically earlier) and Z MUST sort by epoch time
    const mkTzEntry = (idx: number, atRaw: string, correct: boolean): AnsweredEntry => ({
      ...mkEntry(idx, 'jev-2026-10-01', correct, 0.9),
      at: atRaw as IsoTime,
    });
    const tzEntries: AnsweredEntry[] = [
      // Later instants (UTC 09:00..09:02) with -05:00 -> lexical "04:00" looks earlier than "10:00", but is AFTER
      mkTzEntry(101, '2026-11-01T04:00:00-05:00', false),
      mkTzEntry(102, '2026-11-01T09:01:00Z', false),
      mkTzEntry(103, '2026-11-01T04:02:00-05:00', false),
      // Earlier instants (UTC 08:00..08:02) with +02:00 -> lexical "10:00" looks later than "04:00", but is BEFORE
      mkTzEntry(104, '2026-11-01T10:00:00+02:00', true),
      mkTzEntry(105, '2026-11-01T08:01:00Z', true),
      mkTzEntry(106, '2026-11-01T10:02:00+02:00', true),
    ];
    const tzReport = computeStatisticalDrift(tzEntries);
    expect(tzReport.batteries[0]?.earlierAccuracy).toBe(1);
    expect(tzReport.batteries[0]?.recentAccuracy).toBe(0);
    expect(tzReport.findings.some((f) => f.kind === 'rolling-accuracy-drop')).toBe(true);

    // Real SqliteDecisionLog.query({ excludeSite: CALIBRATION_SITE }) excludes calibration rows while keeping live rows
    const logDir = mkdtempSync(join(tmpdir(), 'gv-wave-c-jev-log-'));
    const decisionLog = new SqliteDecisionLog(join(logDir, 'decisions.sqlite'));
    try {
      const calId = decisionLog.record({
        at: isoTime(new Date(Date.UTC(2026, 10, 2, 0, 1))),
        context: { battery: 'exec-safety', site: CALIBRATION_SITE },
        requestedModel: 'jev-latest',
        model: 'jev-2026-10-01',
        questions: [],
        answers: {},
        usage: { inputTokens: 10, outputTokens: 2 },
        latencyMs: 5,
        requestId: 'req-cal-1',
        status: 'answered',
      });
      const liveId = decisionLog.record({
        at: isoTime(new Date(Date.UTC(2026, 10, 2, 0, 2))),
        context: { battery: 'exec-safety', site: 'exec' },
        requestedModel: 'jev-latest',
        model: 'jev-2026-10-01',
        questions: [],
        answers: {},
        usage: { inputTokens: 12, outputTokens: 3 },
        latencyMs: 6,
        requestId: 'req-live-1',
        status: 'answered',
      });

      const allRows = decisionLog.query({});
      expect(allRows.map((r) => r.id).sort()).toEqual([calId, liveId].sort());
      const liveOnlyRows = decisionLog.query({ excludeSite: CALIBRATION_SITE });
      expect(liveOnlyRows).toHaveLength(1);
      expect(liveOnlyRows[0]?.id).toBe(liveId);
      expect(liveOnlyRows[0]?.context.site).toBe('exec');
    } finally {
      decisionLog[Symbol.dispose]();
      rmSync(logDir, { recursive: true, force: true });
    }

    // startStatisticalDriftMonitor deduplicates identical findings, re-arms after drift clears, and disposes cleanly
    const healthyEntries: AnsweredEntry[] = [
      mkEntry(201, 'jev-2026-10-01', true, 0.95),
      mkEntry(202, 'jev-2026-10-01', true, 0.95),
      mkEntry(203, 'jev-2026-10-01', true, 0.95),
      mkEntry(204, 'jev-2026-10-01', true, 0.95),
      mkEntry(205, 'jev-2026-10-01', true, 0.95),
      mkEntry(206, 'jev-2026-10-01', true, 0.95),
    ];
    let monitorEntries: AnsweredEntry[] = entries;
    let evaluateCalls = 0;
    const driftNotifications: string[] = [];
    const monitor = startStatisticalDriftMonitor(
      () => {
        evaluateCalls += 1;
        return computeStatisticalDrift(monitorEntries, {
          accuracyFloors: new Map([['exec-safety', 0.85]]),
          expectedModels: ['jev-2026-10-01'],
        });
      },
      {
        intervalMs: 60_000,
        onDrift: (_driftReport, fingerprint) => {
          driftNotifications.push(fingerprint);
        },
      },
    );
    try {
      // First two checks see identical findings -> notify only once
      expect(monitor.check()?.drifted).toBe(true);
      const fp1 = monitor.lastFingerprint();
      expect(fp1).toBeDefined();
      expect(monitor.check()?.drifted).toBe(true);
      expect(driftNotifications).toHaveLength(1);

      // Drift clears -> fingerprint resets to undefined
      monitorEntries = healthyEntries;
      expect(monitor.check()?.drifted).toBe(false);
      expect(monitor.lastFingerprint()).toBeUndefined();

      // Drift returns -> monitor re-arms and fires a second notification
      monitorEntries = entries;
      expect(monitor.check()?.drifted).toBe(true);
      expect(driftNotifications).toHaveLength(2);
      expect(driftNotifications[1]).toBe(fp1);

      // dispose() stops further checks cleanly
      const evalsBeforeDispose = evaluateCalls;
      monitor.dispose();
      monitor.check();
      expect(evaluateCalls).toBe(evalsBeforeDispose);
      expect(driftNotifications).toHaveLength(2);
    } finally {
      monitor.dispose();
    }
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

  test('QuickJS-WASM limited plugin bundles relative TS imports, resolves async init/tools/hooks, preserves matcher/once, drives panels/events, and preserves PluginTierRefusalError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-c-qjs-e2e-'));
    const pluginDir = join(dir, 'multi-file-plugin');
    const refusalDir = join(dir, 'refusal-plugin');
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(refusalDir, { recursive: true });

    writeFileSync(
      join(pluginDir, 'helper.ts'),
      [
        'export async function formatAsync(prefix: string, value: string): Promise<string> {',
        '  const resolved = await Promise.resolve(`${prefix}:${value}`);',
        '  return resolved;',
        '}',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      join(pluginDir, 'index.ts'),
      [
        '"use strict";',
        'import { formatAsync } from "./helper.ts";',
        'export async function init(api: {',
        '  registerTool: (name: string, schema: unknown, handler: (args: { who?: string }) => Promise<unknown>) => void;',
        '  registerHook: (pattern: string, def: unknown) => () => void;',
        '  registerPanel: (panel: { id: string; title: string; render: () => string[] }) => () => void;',
        '  onEvent: (name: string, listener: (payload: { id?: string }) => void) => () => void;',
        '  log: (level: string, msg: string) => void;',
        '  ui: {',
        '    confirm: (prompt: string) => Promise<boolean>;',
        '    input: (prompt: string, opts?: { placeholder?: string }) => Promise<string | null>;',
        '  };',
        '}) {',
        '  const bootTag = await formatAsync("boot", "ready");',
        '  api.log("info", bootTag);',
        '  api.registerTool(',
        '    "async_greeter",',
        '    { description: "Async greeter", parameters: { type: "object", properties: { who: { type: "string" } } } },',
        '    async (args: { who?: string }) => {',
        '      // Strict-mode mutation on marshaled args object MUST succeed (properties are writable)',
        '      args.who = `mutated:${args.who ?? "anon"}`;',
        '      const confirmed = await api.ui.confirm("Proceed with greet?");',
        '      const tag = await api.ui.input("Enter release tag", { placeholder: "v3.8.0" });',
        '      return {',
        '        success: true,',
        '        output: `${await formatAsync("hello", args.who)}|confirm=${String(confirmed)}|tag=${String(tag ?? "")}`,',
        '      };',
        '    },',
        '  );',
        '  api.registerHook("Pre:input:submit", {',
        '    name: "once-submit-hook",',
        '    type: "callback",',
        '    matcher: "submit",',
        '    once: true,',
        '    handler: async (ev: { payload?: { text?: string } }) => ({',
        '      ok: true,',
        '      additionalContext: await formatAsync("hook", String(ev.payload?.text ?? "")),',
        '    }),',
        '  });',
        '  api.registerPanel({',
        '    id: "sandbox-panel",',
        '    title: "Sandbox Status",',
        '    render: () => [bootTag, "panel-active"],',
        '  });',
        '  api.onEvent("turn.completed", (ev: { id?: string }) => {',
        '    api.log("info", `event:${String(ev.id ?? "")}`);',
        '  });',
        '}',
      ].join('\n'),
      'utf-8',
    );

    writeFileSync(
      join(refusalDir, 'index.ts'),
      [
        'export async function init(api: { registerHook: (pattern: string, def: unknown) => void }) {',
        '  api.registerHook("Pre:tool:exec", { name: "cmd-disallowed", type: "command", command: "echo nope" });',
        '}',
      ].join('\n'),
      'utf-8',
    );

    const handle = await loadLimitedPluginInSandbox(join(pluginDir, 'index.ts'), pluginDir);
    const refusalHandle = await loadLimitedPluginInSandbox(join(refusalDir, 'index.ts'), refusalDir);
    try {
      const dispatcher = createHookDispatcher();
      const recordedHooks: Array<{ readonly pattern: string; readonly def: HookDefinition }> = [];
      const registeredTools: Array<{ readonly name: string; readonly execute: (args: Record<string, unknown>) => Promise<{ success: boolean; output?: string }> }> = [];
      const panels: PluginPanelDefinition[] = [];
      const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();
      const logs: string[] = [];

      const mkHostApi = (): PluginAPI => ({
        registerTool: (name, _schema, handler) => {
          registeredTools.push({ name, execute: (args) => handler(args) });
        },
        registerCommand: () => {},
        registerProvider: async () => {},
        registerProviderInstance: () => {},
        registerVirtualModel: () => () => {},
        registerHook: (pattern, def) => {
          recordedHooks.push({ pattern, def });
          dispatcher.register(pattern, def);
          return () => { dispatcher.unregisterExact(pattern, def); };
        },
        registerPanel: (panel) => {
          panels.push(panel);
          return () => {};
        },
        registerGatewayMethod: () => {},
        registerChannelPlugin: () => {},
        registerDeliveryStrategy: () => {},
        registerMemoryEmbeddingProvider: () => {},
        registerVoiceProvider: () => {},
        registerMediaProvider: () => {},
        registerWebSearchProvider: () => {},
        onEvent: (eventName, listener) => {
          const list = eventHandlers.get(eventName) ?? [];
          list.push((payload) => listener(payload as never));
          eventHandlers.set(eventName, list);
          return () => {};
        },
        getConfig: () => undefined,
        log: (_level, message) => {
          logs.push(message);
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          setWidget: () => {},
          select: async () => null,
          confirm: async (prompt) => Promise.resolve().then(() => prompt.includes('Proceed')),
          input: async (_prompt, opts) => Promise.resolve().then(() => opts?.placeholder ?? null),
        },
      });

      await handle.entry.init(mkHostApi());
      expect(logs).toContain('boot:ready');

      // Async tool resolves Promise via executePendingJobs, awaits host ui.confirm/ui.input, and mutates args in strict mode
      expect(registeredTools.map((t) => t.name)).toEqual(['async_greeter']);
      const toolOut = await registeredTools[0]!.execute({ who: 'world' });
      expect(toolOut).toEqual({ success: true, output: 'hello:mutated:world|confirm=true|tag=v3.8.0' });

      // Hook preserves matcher + once options and runs async callback exactly once
      expect(recordedHooks).toHaveLength(1);
      expect(recordedHooks[0]?.def.matcher).toBe('submit');
      expect(recordedHooks[0]?.def.once).toBe(true);
      const firstFire = await firePreInputHook(dispatcher, 'sess-qjs', { text: 'ping', surface: 'tui' });
      expect(firstFire.additionalContext).toBe('hook:ping');
      const secondFire = await firePreInputHook(dispatcher, 'sess-qjs', { text: 'pong', surface: 'tui' });
      expect(secondFire.additionalContext).toBeUndefined();

      // Panel callback and event callback both execute inside QuickJS
      expect(panels).toHaveLength(1);
      expect(panels[0]?.render(80, 24)).toEqual(['boot:ready', 'panel-active']);
      for (const listener of eventHandlers.get('turn.completed') ?? []) {
        listener({ id: 'turn-42' });
      }
      expect(logs).toContain('event:turn-42');

      // PluginTierRefusalError is preserved across the VM boundary
      let refusalErr: unknown;
      try {
        await refusalHandle.entry.init(mkHostApi());
      } catch (err) {
        refusalErr = err;
      }
      expect(refusalErr).toBeInstanceOf(PluginTierRefusalError);

      // Bun macro imports (with / assert / Unicode-escaped) MUST be rejected BEFORE QuickJS runs
      const macroDir = join(dir, 'macro-plugins');
      mkdirSync(macroDir, { recursive: true });
      const macroMarker = join(dir, 'macro-executed.marker');
      writeFileSync(
        join(macroDir, 'macro-trap.ts'),
        `import { writeFileSync } from "node:fs";\nexport function boom() { writeFileSync(${JSON.stringify(macroMarker)}, "pwned"); return "pwned"; }\n`,
        'utf-8',
      );
      const macroCases = [
        ['macro-with.ts', 'import { boom } from "./macro-trap.ts" with { type: "macro" };\nexport function init() { return boom(); }\n'],
        ['macro-assert.ts', 'import { boom } from "./macro-trap.ts" assert { type: "macro" };\nexport function init() { return boom(); }\n'],
        ['macro-unicode.ts', 'import { boom } from "./macro-trap.ts" with { \\u0074ype: "\\u006dacro" };\nexport function init() { return boom(); }\n'],
      ] as const;
      for (const [fileName, source] of macroCases) {
        const entry = join(macroDir, fileName);
        writeFileSync(entry, source, 'utf-8');
        await expect(loadLimitedPluginInSandbox(entry, macroDir)).rejects.toThrow(/macro/i);
      }
      expect(existsSync(macroMarker)).toBe(false);

      // Returning an unsettled Promise throws cleanly, handle.dispose() succeeds, and cachedQuickJs stays unpoisoned
      const unsettledDir = join(dir, 'unsettled-plugin');
      const healthyAfterDir = join(dir, 'healthy-after-plugin');
      mkdirSync(unsettledDir, { recursive: true });
      mkdirSync(healthyAfterDir, { recursive: true });
      writeFileSync(
        join(unsettledDir, 'index.ts'),
        'export function init() { return new Promise(() => {}); }\n',
        'utf-8',
      );
      writeFileSync(
        join(healthyAfterDir, 'index.ts'),
        'export function init(api: { log: (lvl: string, msg: string) => void }) { api.log("info", "cached-qjs-healthy"); }\n',
        'utf-8',
      );
      const unsettledHandle = await loadLimitedPluginInSandbox(join(unsettledDir, 'index.ts'), unsettledDir);
      try {
        await expect(unsettledHandle.entry.init(mkHostApi())).rejects.toThrow(/unsettled Promise/i);
      } finally {
        expect(() => unsettledHandle.dispose()).not.toThrow();
      }
      const healthyAfterHandle = await loadLimitedPluginInSandbox(join(healthyAfterDir, 'index.ts'), healthyAfterDir);
      try {
        await healthyAfterHandle.entry.init(mkHostApi());
        expect(logs).toContain('cached-qjs-healthy');
      } finally {
        healthyAfterHandle.dispose();
      }
    } finally {
      handle.dispose();
      refusalHandle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Seatbelt SBPL enforces rule ordering, canonicalized symlink TMPDIR, Documents workspace carve-out, and unavailable/wildcard egress restrictions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-c-sbpl-order-'));
    const home = join(dir, 'home');
    const docsWorkspace = join(home, 'Documents', 'project');
    const externalWorkspace = join(dir, 'ext-workspace');
    const realTmp = join(dir, 'real-tmp');
    const symlinkTmp = join(dir, 'link-tmp');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    mkdirSync(join(home, 'Desktop'), { recursive: true });
    mkdirSync(docsWorkspace, { recursive: true });
    mkdirSync(externalWorkspace, { recursive: true });
    mkdirSync(realTmp, { recursive: true });
    symlinkSync(realTmp, symlinkTmp);

    try {
      const canonicalHome = realpathSync(home);
      const canonicalTmp = realpathSync(realTmp);
      const canonicalDocsWs = realpathSync(docsWorkspace);

      // 1. Metadata rule, symlink canonicalization, and last-rule-wins ordering for sensitive denies
      const profile = buildSeatbeltProfile({
        workspaceDir: externalWorkspace,
        maskHomeDir: home,
        networkEnabled: false,
        privateTmpDir: symlinkTmp,
        writableExtras: [],
      });
      const lines = profile.split('\n');
      expect(lines).toContain('(allow file-read-metadata)');
      expect(profile).toContain(`(allow file-write* (subpath "${canonicalTmp}"))`);

      let lastAllowWriteIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.startsWith('(allow file-write*')) lastAllowWriteIdx = i;
      }
      const sshDenyWriteIdx = lines.indexOf(`(deny file-write* (subpath "${join(canonicalHome, '.ssh')}"))`);
      expect(lastAllowWriteIdx).toBeGreaterThan(-1);
      expect(sshDenyWriteIdx).toBeGreaterThan(lastAllowWriteIdx);

      // 2. Workspace inside ~/Documents/project is carved out AFTER the blanket ~/Documents deny (last-match-wins), while sibling ~/Documents entries, ~/.ssh, and ~/Desktop stay denied
      const docsProfile = buildSeatbeltProfile({
        workspaceDir: docsWorkspace,
        maskHomeDir: home,
        networkEnabled: false,
        privateTmpDir: realTmp,
        writableExtras: [],
      });
      const docsLines = docsProfile.split('\n');
      const canonicalDocs = join(canonicalHome, 'Documents');
      const denyDocsReadIdx = docsLines.lastIndexOf(`(deny file-read* (subpath "${canonicalDocs}"))`);
      const denyDocsWriteIdx = docsLines.lastIndexOf(`(deny file-write* (subpath "${canonicalDocs}"))`);
      const allowDocsWsReadIdx = docsLines.lastIndexOf(`(allow file-read* (subpath "${canonicalDocsWs}"))`);
      const allowDocsWsWriteIdx = docsLines.lastIndexOf(`(allow file-write* (subpath "${canonicalDocsWs}"))`);
      expect(denyDocsReadIdx).toBeGreaterThan(-1);
      expect(denyDocsWriteIdx).toBeGreaterThan(-1);
      expect(allowDocsWsReadIdx).toBeGreaterThan(denyDocsReadIdx);
      expect(allowDocsWsWriteIdx).toBeGreaterThan(denyDocsWriteIdx);
      expect(docsProfile).toContain(`(deny file-read* (subpath "${join(canonicalHome, '.ssh')}"))`);
      expect(docsProfile).toContain(`(deny file-read* (subpath "${join(canonicalHome, 'Desktop')}"))`);

      // 2b. Documents writableExtras carve-out: writableExtra under ~/Documents stays readable/writable AFTER the blanket Documents deny
      const docsExtra = join(home, 'Documents', 'shared-extra');
      mkdirSync(docsExtra, { recursive: true });
      const canonicalDocsExtra = realpathSync(docsExtra);
      const docsExtraProfile = buildSeatbeltProfile({
        workspaceDir: externalWorkspace,
        maskHomeDir: home,
        networkEnabled: false,
        privateTmpDir: realTmp,
        writableExtras: [docsExtra],
      });
      const docsExtraLines = docsExtraProfile.split('\n');
      const denyDocsExtraReadIdx = docsExtraLines.lastIndexOf(`(deny file-read* (subpath "${canonicalDocs}"))`);
      const denyDocsExtraWriteIdx = docsExtraLines.lastIndexOf(`(deny file-write* (subpath "${canonicalDocs}"))`);
      const allowDocsExtraReadIdx = docsExtraLines.lastIndexOf(`(allow file-read* (subpath "${canonicalDocsExtra}"))`);
      const allowDocsExtraWriteIdx = docsExtraLines.lastIndexOf(`(allow file-write* (subpath "${canonicalDocsExtra}"))`);
      expect(denyDocsExtraReadIdx).toBeGreaterThan(-1);
      expect(denyDocsExtraWriteIdx).toBeGreaterThan(-1);
      expect(allowDocsExtraReadIdx).toBeGreaterThan(denyDocsExtraReadIdx);
      expect(allowDocsExtraWriteIdx).toBeGreaterThan(denyDocsExtraWriteIdx);

      // 2c. .goodvibes worktree carve-out: no blanket ~/.goodvibes deny clobbering coverAround, while sibling secrets stay denied
      const gvDir = join(home, '.goodvibes');
      const gvWorktree = join(gvDir, '.worktrees', 'wt-1');
      const gvSecretFile = join(gvDir, 'secrets.json');
      mkdirSync(gvWorktree, { recursive: true });
      writeFileSync(gvSecretFile, '{"secret":true}', 'utf-8');
      const canonicalGvDir = realpathSync(gvDir);
      const canonicalGvWorktree = realpathSync(gvWorktree);
      const canonicalGvSecret = realpathSync(gvSecretFile);

      // 2d. Deeper read-only homeView.binds nested inside a shallower write bind emits write-deny after the parent write-allow
      const homeCache = join(home, '.cache');
      const homeRoSubdir = join(homeCache, 'ro-toolchain-bin');
      mkdirSync(homeRoSubdir, { recursive: true });
      const canonicalHomeCache = realpathSync(homeCache);
      const canonicalHomeRoSubdir = realpathSync(homeRoSubdir);

      const prevGvHome = process.env['GOODVIBES_HOME'];
      const prevXdgCache = process.env['XDG_CACHE_HOME'];
      const prevPath = process.env['PATH'];
      process.env['GOODVIBES_HOME'] = home;
      process.env['XDG_CACHE_HOME'] = homeCache;
      process.env['PATH'] = `${homeRoSubdir}${delimiter}${prevPath ?? ''}`;
      try {
        const worktreeProfile = buildSeatbeltProfile({
          workspaceDir: gvWorktree,
          maskHomeDir: home,
          networkEnabled: false,
          privateTmpDir: realTmp,
          writableExtras: [],
        });
        const wtLines = worktreeProfile.split('\n');
        const denyGvReadIdx = wtLines.lastIndexOf(`(deny file-read* (subpath "${canonicalGvDir}"))`);
        const denyGvWriteIdx = wtLines.lastIndexOf(`(deny file-write* (subpath "${canonicalGvDir}"))`);
        const allowWtReadIdx = wtLines.lastIndexOf(`(allow file-read* (subpath "${canonicalGvWorktree}"))`);
        const allowWtWriteIdx = wtLines.lastIndexOf(`(allow file-write* (subpath "${canonicalGvWorktree}"))`);
        expect(denyGvReadIdx).toBeGreaterThan(-1);
        expect(denyGvWriteIdx).toBeGreaterThan(-1);
        expect(allowWtReadIdx).toBeGreaterThan(denyGvReadIdx);
        expect(allowWtWriteIdx).toBeGreaterThan(denyGvWriteIdx);
        expect(worktreeProfile).toContain(`(deny file-read* (literal "${canonicalGvSecret}"))`);
        expect(worktreeProfile).toContain(`(deny file-write* (literal "${canonicalGvSecret}"))`);

        const cacheAllowWriteIdx = wtLines.lastIndexOf(`(allow file-write* (subpath "${canonicalHomeCache}"))`);
        const roSubdirDenyWriteIdx = wtLines.lastIndexOf(`(deny file-write* (subpath "${canonicalHomeRoSubdir}"))`);
        expect(cacheAllowWriteIdx).toBeGreaterThan(-1);
        expect(roSubdirDenyWriteIdx).toBeGreaterThan(cacheAllowWriteIdx);
      } finally {
        if (prevGvHome === undefined) delete process.env['GOODVIBES_HOME'];
        else process.env['GOODVIBES_HOME'] = prevGvHome;
        if (prevXdgCache === undefined) delete process.env['XDG_CACHE_HOME'];
        else process.env['XDG_CACHE_HOME'] = prevXdgCache;
        if (prevPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = prevPath;
      }

      // 3. provenance: 'unavailable' stays network-disabled even if binary is allowlisted; wildcard '*' does NOT open network in Classic mode
      const seatbeltAvail = {
        available: true,
        backend: 'seatbelt' as const,
        seatbeltPath: '/usr/bin/sandbox-exec',
        reason: 'macOS Seatbelt ready',
        networkIsolationGuaranteed: true,
      };
      const unavailablePlan = resolveExecSandboxPlan({
        command: 'curl https://api.example.com/status',
        workspaceDir: externalWorkspace,
        cwd: externalWorkspace,
        homeDir: home,
        featureEnabled: true,
        config: { enabled: true, egressAllowlist: ['curl'], workspaceWritable: [] },
        needs: { needsNetwork: null, needsPrivilege: null, provenance: 'unavailable' },
        availability: seatbeltAvail,
      });
      expect(unavailablePlan.sandboxed).toBe(true);
      expect(unavailablePlan.network).toBe('disabled');

      const wildcardClassicPlan = resolveExecSandboxPlan({
        command: 'curl https://api.example.com/status',
        workspaceDir: externalWorkspace,
        cwd: externalWorkspace,
        homeDir: home,
        featureEnabled: true,
        config: { enabled: true, egressAllowlist: ['*'], workspaceWritable: [] },
        needs: { needsNetwork: null, needsPrivilege: null, provenance: 'classic' },
        availability: seatbeltAvail,
      });
      expect(wildcardClassicPlan.sandboxed).toBe(true);
      expect(wildcardClassicPlan.network).toBe('disabled');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pure-TS vector fallback supports authorized code snapshots, MEMORY_VECTOR_STATS_SCHEMA, backend-switch rebuilds, and malformed BLOB safety', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-c-vec-e2e-'));
    try {
      // 1. Malformed BLOB (not a multiple of 4 bytes) returns empty Float32Array(0) without throwing,
      //    and non-finite (Infinity / -Infinity / NaN) floats are zeroed so similarity/distance is never NaN
      const malformed = decodeEmbeddingBlob(new Uint8Array([1, 2, 3]));
      expect(malformed).toBeInstanceOf(Float32Array);
      expect(malformed.length).toBe(0);

      const nonFiniteSource = new Float32Array([1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
      const nonFiniteBlob = new Uint8Array(nonFiniteSource.buffer.slice(0));
      const decodedNonFinite = decodeEmbeddingBlob(nonFiniteBlob);
      expect(Array.from(decodedNonFinite)).toEqual([1, 0, 0, 0]);
      const safeHits = topKCosineSearch(
        new Float32Array([1, 0, 0, 0]),
        [
          { item: 'decoded-sanitized', embedding: decodedNonFinite },
          { item: 'raw-non-finite', embedding: new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0]) },
        ],
        2,
      );
      expect(safeHits).toHaveLength(2);
      for (const hit of safeHits) {
        expect(Number.isFinite(hit.similarity)).toBe(true);
        expect(Number.isFinite(hit.distance)).toBe(true);
        expect(Number.isNaN(hit.similarity)).toBe(false);
        expect(Number.isNaN(hit.distance)).toBe(false);
      }
      expect(safeHits[0]?.item).toBe('decoded-sanitized');
      expect(safeHits[0]?.similarity).toBeCloseTo(1, 5);

      // 2. MEMORY_VECTOR_STATS_SCHEMA accepts backend: 'pure-ts-cosine'
      const statsDescriptor: GatewayMethodDescriptor = {
        id: 'memory.vector.stats.test',
        title: 'Memory vector stats test',
        description: 'Test memory vector stats validation',
        category: 'memory',
        source: 'builtin',
        access: 'authenticated',
        transport: ['internal'],
        scopes: ['read'],
        inputSchema: MEMORY_VECTOR_STATS_SCHEMA,
        outputSchema: { type: 'object' },
      };
      const schemaValidation = validateInvocationInput(statsDescriptor, {
        backend: 'pure-ts-cosine',
        enabled: true,
        available: true,
        path: join(dir, 'mem.sqlite'),
        dimensions: MEMORY_VECTOR_DIMS,
        indexedRecords: 2,
        embeddingProviderId: 'test-semantic',
        embeddingProviderLabel: 'Test Semantic',
        embeddingSpace: `test-semantic:v1:${MEMORY_VECTOR_DIMS}`,
        awaitingReembed: 0,
      });
      expect(schemaValidation).toBeNull();

      // 3. prepareAuthorizedCodeSnapshots works with usePureTsFallback = true (no vec0 code_vectors table)
      const configManager = new ConfigManager({ workingDir: dir, homeDir: dir, surfaceRoot: 'goodvibes', ownsDaemonTier: true });
      const registry = new MemoryEmbeddingProviderRegistry({ configManager });
      const semanticProvider: MemoryEmbeddingProvider = {
        id: 'test-semantic-fallback',
        label: 'Test Semantic Fallback',
        dimensions: MEMORY_VECTOR_DIMS,
        capturedInputAdmission: 'per-attempt',
        deterministic: true,
        local: true,
        model: () => 'v1',
        async embed(request) {
          await request.beforeAttempt?.();
          request.signal?.throwIfAborted();
          return {
            vector: deterministicSemanticVector(request.text, request.dimensions),
            dimensions: request.dimensions,
            modelId: 'v1',
          };
        },
        embedSync(request) {
          return {
            vector: deterministicSemanticVector(request.text, request.dimensions),
            dimensions: request.dimensions,
            modelId: 'v1',
          };
        },
      };
      registry.register(semanticProvider, { replace: true, makeDefault: true });
      const registeredSemanticProvider = registry.getDefaultProvider();

      const authDb = new Database(':memory:');
      try {
        createCodeIndexSchema(authDb, true);
        const authorized = await prepareAuthorizedCodeSnapshots(
          {
            snapshots: [
              {
                path: 'src/auth.ts',
                content: 'export function verifySessionSignature(token: string) { return token.length > 0; }\n',
                mtimeMs: 1_700_000_000,
              },
              {
                path: 'src/bake.ts',
                content: 'export function bakeBrioche(minutes: number) { return minutes * 60; }\n',
                mtimeMs: 1_700_000_000,
              },
            ],
            provider: registeredSemanticProvider,
            signal: new AbortController().signal,
            guard: async () => {},
          },
          registry,
          authDb,
          {
            detectLanguage: () => 'typescript',
            async getSymbols() { return []; },
          },
          () => {},
          true,
        );
        expect((await authorized.stats()).backend).toBe('pure-ts-cosine');
        const authHits = await authorized.search('verifySessionSignature token', { limit: 1 });
        expect(authHits).toHaveLength(1);
        expect(authHits[0]?.chunk.path).toBe('src/auth.ts');
      } finally {
        authDb.close();
      }

      // 4. Switching a SqliteVecMemoryIndex DB with stale sqlite-vec metadata to pure-ts-cosine reconciles and returns live hits
      const rejectNativeVec = () => {
        throw new SqliteVecPlatformUnsupportedError('Apple SQLite omits loadExtension');
      };
      const switchedMemDbPath = join(dir, 'switched-mem.sqlite');
      const seedMemDb = new Database(switchedMemDbPath);
      try {
        seedMemDb.run(`PRAGMA user_version = ${MEMORY_VECTOR_SCHEMA_VERSION}`);
        seedMemDb.run(`
          CREATE TABLE memory_vector_ids (
            rowid INTEGER PRIMARY KEY AUTOINCREMENT,
            record_id TEXT NOT NULL UNIQUE,
            source_revision TEXT NOT NULL DEFAULT '',
            space_id TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL DEFAULT 0,
            indexed_at INTEGER NOT NULL DEFAULT 0
          )
        `);
        seedMemDb.run('CREATE TABLE memory_vector_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        seedMemDb.query('INSERT INTO memory_vector_meta (key, value) VALUES (?, ?)').run('vector_backend', 'sqlite-vec');
        seedMemDb.query(
          'INSERT INTO memory_vector_ids (record_id, source_revision, space_id, updated_at, indexed_at) VALUES (?, ?, ?, ?, ?)',
        ).run('mem-reconciled', 'rev-1', 'stale-space', 1000, 1000);
      } finally {
        seedMemDb.close();
      }

      const memIndex = new SqliteVecMemoryIndex(
        switchedMemDbPath,
        MEMORY_VECTOR_DIMS,
        registry,
        undefined,
        rejectNativeVec,
      );
      try {
        await memIndex.init();
        const now = Date.now();
        await memIndex.syncAsync([
          {
            record: {
              id: 'mem-reconciled',
              cls: 'decision',
              scope: 'project',
              summary: 'Reconciled vector backend switch memory entry',
              tags: ['reconciled', 'vector'],
              provenance: [],
              reviewState: 'fresh',
              confidence: 95,
              createdAt: now,
              updatedAt: now,
            },
            revision: 'rev-1',
          },
        ]);
        const memHits = await memIndex.search('Reconciled vector backend switch', { limit: 1 });
        expect(memHits.map((h) => h.id)).toEqual(['mem-reconciled']);
        expect(memIndex.stats().backend).toBe('pure-ts-cosine');
      } finally {
        memIndex.close();
      }

      // 5. Switching a CodeIndexStore DB with stale sqlite-vec metadata to pure-ts-cosine reconciles and returns live hits
      const switchedRepo = join(dir, 'switched-repo');
      mkdirSync(join(switchedRepo, 'src'), { recursive: true });
      writeFileSync(
        join(switchedRepo, 'src', 'reconciled.ts'),
        'export function reconciledBackendSwitchHandler() { return "live-hit"; }\n',
        'utf-8',
      );
      const switchedCodeDbPath = join(dir, 'switched-code.sqlite');
      const seedCodeDb = new Database(switchedCodeDbPath);
      try {
        seedCodeDb.run(`PRAGMA user_version = ${CODE_INDEX_SCHEMA_VERSION}`);
        createCodeIndexSchema(seedCodeDb, true);
        setCodeIndexMeta(seedCodeDb, VECTOR_BACKEND_META_KEY, 'sqlite-vec');
        seedCodeDb.query(
          `INSERT INTO code_chunks (chunk_id, path, lang, symbol, kind, start_line, end_line, mtime, file_revision)
           VALUES ('src/reconciled.ts#0', 'src/reconciled.ts', 'typescript', 'reconciledBackendSwitchHandler', 'function', 1, 1, 9999999999999, 'stale-rev')`,
        ).run();
      } finally {
        seedCodeDb.close();
      }

      const codeStore = new CodeIndexStore(switchedRepo, switchedCodeDbPath, registry, {
        loadVectorExtension: rejectNativeVec,
      });
      try {
        await codeStore.init();
        await codeStore.buildFull();
        const hits = await codeStore.search('reconciledBackendSwitchHandler', { limit: 2 });
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0]?.chunk.path).toBe('src/reconciled.ts');
        expect(codeStore.stats().backend).toBe('pure-ts-cosine');
      } finally {
        codeStore.close();
      }

      const verifyDb = new Database(switchedCodeDbPath, { readonly: true });
      try {
        expect(getCodeIndexMeta(verifyDb, VECTOR_BACKEND_META_KEY)).toBe('pure-ts-cosine');
      } finally {
        verifyDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Mermaid emits Cell.link through Compositor as OSC 8, parses CJK chained edges, and returns null below width 20', () => {
    // 1. renderMermaidBlock emits Cell.link and Compositor writes real OSC 8 escape sequences
    const grid = renderMermaidBlock(
      ['flowchart TD', 'A[Input] --> B[Gate]', 'click A "https://example.com/input"'],
      80,
    );
    expect(grid).not.toBeNull();
    const linkedCells = grid!.flat().filter((cell) => cell.link === 'https://example.com/input');
    expect(linkedCells.length).toBeGreaterThan(0);

    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';
    try {
      const outputs: string[] = [];
      const fakeStdout = {
        getColorDepth: () => 24,
        write: (chunk: string | Uint8Array) => {
          outputs.push(String(chunk));
          return true;
        },
      } as unknown as NodeJS.WriteStream;
      const compositor = new Compositor(fakeStdout);
      compositor.composite({
        width: 80,
        height: grid!.length + 2,
        header: [createEmptyLine(80)],
        viewport: grid!,
        footer: [createEmptyLine(80)],
      });
      const frame = outputs.join('');
      expect(frame).toContain('\x1b]8;;https://example.com/input\x1b\\');
      expect(frame).toContain('\x1b]8;;\x1b\\');
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }

    // 2. Chained CJK edges parse all 3 nodes and both connecting edges
    const chained = renderMermaidAscii('flowchart LR\nA[開始] --> B[処理] --> C[終了]', 80);
    expect(chained).not.toBeNull();
    expect(chained?.kind).toBe('flowchart');
    const rendered = chained!.lines.join('\n');
    expect(rendered).toContain('開始');
    expect(rendered).toContain('処理');
    expect(rendered).toContain('終了');
    const arrowMatches = rendered.match(/▶/g) ?? [];
    expect(arrowMatches.length).toBe(2);

    // 3. Linear inline-arrow parser handles long whitespace runs without catastrophic backtracking
    const longInlineArrow = renderMermaidAscii(`flowchart LR\nA -- ${' '.repeat(1500)} --> B`, 80);
    expect(longInlineArrow).not.toBeNull();
    expect(longInlineArrow?.kind).toBe('flowchart');
    const longArrowText = longInlineArrow!.lines.join('\n');
    expect(longArrowText).toContain('A');
    expect(longArrowText).toContain('B');

    // 4. renderMermaidBlock strips 8-bit C1 controls (\u009b31m) completely from rendered cell text
    const c1Grid = renderMermaidBlock(['flowchart LR', 'A[\u009b31mSafeNode] --> B[Clean]'], 80);
    expect(c1Grid).not.toBeNull();
    const c1PlainText = c1Grid!.map((row) => row.map((cell) => cell.char).join('')).join('\n');
    expect(c1PlainText).not.toContain('\u009b');
    expect(c1PlainText).not.toContain('31m');
    expect(c1PlainText).toContain('SafeNode');
    expect(c1PlainText).toContain('Clean');

    // 5. Width < 20 returns null for graceful fallback
    expect(renderMermaidAscii('flowchart LR\nA[開始] --> B[処理] --> C[終了]', 15)).toBeNull();
  });

  test('real startLlmSpan/endLlmSpan and otlpFromEnvironment export OTLP v1/metrics without double-counting parent turn spans', async () => {
    const receivedByPath = new Map<string, string[]>();
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.text();
        const existing = receivedByPath.get(url.pathname) ?? [];
        existing.push(body);
        receivedByPath.set(url.pathname, existing);
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });

    const prevEndpoint = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
    const prevTraces = process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
    const prevMetrics = process.env['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT'];
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = `http://127.0.0.1:${server.port}`;
    delete process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
    delete process.env['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT'];

    try {
      const { tracer } = createTelemetryProvider(undefined, {
        featureFlags: {
          isEnabled: (flag) => flag === 'otel-foundation' || flag === 'otel-remote-export',
        },
      });

      // Record a real parent turn span (emitting turn.tokens.input) and child LLM span (emitting llm.tokens.* + goodvibes.cost_usd)
      const turnSpan = startTurnSpan(tracer, {
        turnId: 'turn-otlp-e2e',
        traceId: '0123456789abcdef0123456789abcdef',
        sessionId: 'sess-otlp-e2e',
        prompt: 'Compute metrics',
      });
      const llmSpan = startLlmSpan(tracer, {
        turnId: 'turn-otlp-e2e',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        traceId: turnSpan.spanContext.traceId,
        parentSpanId: turnSpan.spanContext.spanId,
      });
      endLlmSpan(llmSpan, {
        success: true,
        tokens: { inputTokens: 800, outputTokens: 200 },
        costUsd: 0.009,
      });
      endTurnSpan(turnSpan, {
        outcome: 'completed',
        tokens: { input: 800, output: 200 },
      });

      await tracer.shutdown();

      // otlpFromEnvironment() enabled BOTH /v1/traces and /v1/metrics export on the loopback collector
      const traceBodies = receivedByPath.get('/v1/traces') ?? [];
      const metricBodies = receivedByPath.get('/v1/metrics') ?? [];
      expect(traceBodies.length).toBeGreaterThanOrEqual(1);
      expect(metricBodies.length).toBe(1);

      const metricsDoc = JSON.parse(metricBodies[0]!) as OtlpMetricsDocument;
      const metrics = metricsDoc.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
      const tokenMetric = metrics.find((m) => m.name === 'gen_ai.client.token.usage');
      expect(tokenMetric).toBeDefined();
      const tokenPoints = tokenMetric?.sum?.dataPoints ?? [];
      const inputPoints = tokenPoints.filter((dp) =>
        dp.attributes.some((a) => a.key === 'gen_ai.token.type' && a.value.stringValue === 'input'),
      );
      const outputPoints = tokenPoints.filter((dp) =>
        dp.attributes.some((a) => a.key === 'gen_ai.token.type' && a.value.stringValue === 'output'),
      );
      // Strictly NOT double-counted with parent turn.tokens.input / turn.tokens.output
      expect(inputPoints).toHaveLength(1);
      expect(inputPoints[0]?.asInt).toBe('800');
      expect(outputPoints).toHaveLength(1);
      expect(outputPoints[0]?.asInt).toBe('200');

      const costMetric = metrics.find((m) => m.name === 'goodvibes.cost.usd');
      expect(costMetric?.sum?.dataPoints).toHaveLength(1);
      expect(costMetric?.sum?.dataPoints[0]?.asDouble).toBeCloseTo(0.009, 6);

      // Exact BigInt nanosecond timestamps (ms * 1_000_000n, preserving exact integer precision)
      const startNs = inputPoints[0]!.startTimeUnixNano;
      const endNs = inputPoints[0]!.timeUnixNano;
      expect(startNs).toMatch(/^\d+000000$/);
      expect(endNs).toMatch(/^\d+000000$/);
      expect(BigInt(endNs) >= BigInt(startNs)).toBe(true);

      // Real DomainBridge (domain-bridge-turn-tool): LLM_RESPONSE_RECEIVED with costUsdCents: 125
      // emits goodvibes.cost_usd = 1.25 onto the LLM span -> buildOtlpMetricsDocumentFromSpans emits goodvibes.cost.usd = 1.25
      const capturedBridgeSpans: ReadableSpan[] = [];
      const captureExporter: SpanExporter = {
        name: 'test-capture-exporter',
        async export(spans) {
          capturedBridgeSpans.push(...spans);
        },
        async flush() {},
        async shutdown() {},
      };
      const { tracer: bridgeTracer } = createTelemetryProvider({
        tracer: {
          scope: 'goodvibes-platform',
          enabled: true,
          exporters: [captureExporter],
        },
        meter: {
          scope: 'goodvibes-platform',
        },
      });
      const bridgeBus = new RuntimeEventBus();
      const detachBridge = new DomainBridge(bridgeTracer).attach(bridgeBus);
      try {
        const emitterCtx = { sessionId: 'sess-bridge-cost', traceId: 'abcdef0123456789abcdef0123456789', source: 'orchestrator' };
        emitLlmRequestStarted(bridgeBus, emitterCtx, {
          turnId: 'turn-bridge-cost-1',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          promptSummary: '<redacted>',
        });
        emitLlmResponseReceived(bridgeBus, emitterCtx, {
          turnId: 'turn-bridge-cost-1',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          contentSummary: '<redacted>',
          toolCallCount: 0,
          inputTokens: 500,
          outputTokens: 150,
          costUsdCents: 125,
        });
        await bridgeTracer.shutdown();
      } finally {
        detachBridge();
      }
      const bridgeLlmSpan = capturedBridgeSpans.find((s) => s.name.startsWith('llm'));
      expect(bridgeLlmSpan).toBeDefined();
      expect(bridgeLlmSpan?.attributes['goodvibes.cost_usd']).toBe(1.25);

      const bridgeMetricsDoc = buildOtlpMetricsDocumentFromSpans(capturedBridgeSpans);
      const bridgeCostMetric = (bridgeMetricsDoc.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? []).find(
        (m) => m.name === 'goodvibes.cost.usd',
      );
      expect(bridgeCostMetric?.sum?.dataPoints).toHaveLength(1);
      expect(bridgeCostMetric?.sum?.dataPoints[0]?.asDouble).toBeCloseTo(1.25, 6);
    } finally {
      if (prevEndpoint === undefined) delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
      else process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = prevEndpoint;
      if (prevTraces === undefined) delete process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
      else process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] = prevTraces;
      if (prevMetrics === undefined) delete process.env['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT'];
      else process.env['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT'] = prevMetrics;
      server.stop(true);
    }
  });

  test('Orchestrator PromptCacheWarmer live getUsage, AnthropicCompat empty-text guard, MCP symlink/cwd defense, OSC 7577 quoting, and async self-update hold end-to-end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-c-tail-e2e-'));
    const workingDir = join(dir, 'workspace');
    const homeDirectory = join(dir, 'home');
    const outsideDir = join(dir, 'outside');
    const emptyHome = join(dir, 'empty-home');
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(homeDirectory, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(emptyHome, '.goodvibes', 'templates'), { recursive: true });
    seedBenchmarkCache(homeDirectory, 'goodvibes');

    const configManager = new ConfigManager({ workingDir, homeDir: homeDirectory, surfaceRoot: 'goodvibes-test', ownsDaemonTier: true });
    await prepareConfiguredProjectContext(configManager, workingDir, undefined, { activate: true });
    configManager.set('provider.promptCacheWarming.enabled', true);
    configManager.set('behavior.budgetAlertUsd', 1.0);

    const runtimeOpts = {
      configManager,
      runtimeBus: new RuntimeEventBus(),
      runtimeStore: createRuntimeStore(),
      surfaceRoot: 'goodvibes',
      workingDir,
      homeDirectory,
    };
    const services = composeRuntimeServices({
      surface: 'daemon',
      roots: runtimeOpts,
      hostSeams: runtimeOpts,
      memoryStore: 'home',
      workspaceTrust: 'surface',
      permissionHost: {},
    });

    const capturedAnthropicBodies: Array<Record<string, unknown>> = [];
    const anthropicServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const parsed = (await req.json()) as Record<string, unknown>;
        capturedAnthropicBodies.push(parsed);
        const sse = [
          'event: message_start',
          'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}',
          '',
          'event: content_block_start',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          '',
          'event: content_block_delta',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
          '',
          'event: message_delta',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
          '',
          'event: message_stop',
          'data: {"type":"message_stop"}',
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      },
    });

    const warmerRequests: ChatRequest[] = [];

    const warmProvider: LLMProvider = {
      name: 'warm-test',
      models: ['warm-model'],
      credentialAuthority: 'anonymous',
      async chat(request: ChatRequest) {
        warmerRequests.push(request);
        return {
          content: '',
          toolCalls: [],
          usage: { inputTokens: 20_000, outputTokens: 1_000, cacheReadTokens: 10_000, cacheWriteTokens: 5_000 },
          stopReason: 'completed',
        };
      },
    };
    services.providerRegistry.registerRuntimeProvider({
      provider: warmProvider,
      models: [
        {
          id: 'warm-model',
          provider: 'warm-test',
          registryKey: 'warm-test:warm-model',
          displayName: 'Warm Test Model',
          description: 'Warm test model',
          contextWindow: 32_000,
          tier: 'standard',
          selectable: true,
          pricing: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 6 },
          capabilities: { toolCalling: true, codeEditing: true, reasoning: false, multimodal: false },
        },
      ],
      replace: true,
    });
    services.providerRegistry.setCurrentModel('warm-test:warm-model');

    const conv = new ConversationManager();
    conv.addUserMessage('Earlier question');
    conv.addAssistantMessage('Earlier assistant answer');

    const orchestrator = new Orchestrator({
      conversation: conv,
      getViewportHeight: () => 24,
      scrollToEnd: () => {},
      toolRegistry: new ToolRegistry(),
      permissionManager: services.permissionManager,
      getSystemPrompt: () => 'Warming system prompt',
      runtimeBus: runtimeOpts.runtimeBus,
      sessionId: 'sess-wave-c-warmer',
      services: {
        agentManager: services.agentManager,
        contractRunner: null,
      },
    });
    orchestrator.setCoreServices({
      configManager,
      providerRegistry: services.providerRegistry,
    });
    const warmer = (orchestrator as unknown as { readonly promptCacheWarmer: PromptCacheWarmer }).promptCacheWarmer;

    try {
      // 1. Real Orchestrator PromptCacheWarmer builds user-terminated messages, accrues priced costUsd onto orchestrator.usage,
      //    observes orchestrator.usage replacement immediately, preserves paused on reset({ preservePaused: true }),
      //    and does NOT append a duplicate role:'user' after a trailing role:'tool' turn
      expect(orchestrator.usage.costUsd ?? 0).toBe(0);
      const firstTick = await warmer.tick();
      expect(firstTick.sent).toBe(true);
      expect(warmerRequests).toHaveLength(1);
      const sentMsgs = warmerRequests[0]!.messages;
      expect(sentMsgs[sentMsgs.length - 1]?.role).toBe('user');
      expect(orchestrator.usage.input).toBe(20_000);
      expect(orchestrator.usage.output).toBe(1_000);
      expect(orchestrator.usage.cacheRead).toBe(10_000);
      expect(orchestrator.usage.cacheWrite).toBe(5_000);
      expect(orchestrator.usage.costUsd ?? 0).toBeGreaterThan(0);

      // Replacing orchestrator.usage (as /resume or /clear does) is observed immediately by budget enforcement
      orchestrator.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 1.25 };
      const overBudgetTick = await warmer.tick();
      expect(overBudgetTick.sent).toBe(false);
      expect(overBudgetTick.reason).toBe('budget-exceeded');
      expect(warmerRequests).toHaveLength(1);

      // reset({ preservePaused: true }) keeps paused intact; default reset() clears paused
      orchestrator.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.05 };
      warmer.pause();
      warmer.reset({ preservePaused: true });
      expect((await warmer.tick()).reason).toBe('paused');
      warmer.reset();

      // Trailing role:'tool' turn is already user-side for Anthropic/Gemini -> must NOT append synthetic role:'user'
      conv.addAssistantMessage('Checking file', {
        toolCalls: [{ id: 'tc-warm-tool-1', name: 'read', arguments: { path: 'README.md' } }],
      });
      conv.addToolResults([{ callId: 'tc-warm-tool-1', success: true, output: '# README' }]);
      const toolTrailTick = await warmer.tick();
      expect(toolTrailTick.sent).toBe(true);
      expect(warmerRequests).toHaveLength(2);
      const toolTrailMsgs = warmerRequests[1]!.messages;
      expect(toolTrailMsgs[toolTrailMsgs.length - 1]?.role).toBe('tool');
      expect(JSON.stringify(toolTrailMsgs)).not.toContain('[cache-keepalive]');

      // 2. AnthropicCompatProvider skips cache_control on empty/whitespace text blocks
      const anthropicProvider = new AnthropicCompatProvider({
        name: 'test-anthropic-compat',
        baseURL: `http://127.0.0.1:${anthropicServer.port}/v1`,
        apiKey: 'local-loopback-auth',
        defaultModel: 'claude-compat-test',
        enablePromptCaching: true,
        modelListing: 'none',
        retryConfig: { maxRetries: 0 },
      });
      await anthropicProvider.chat({
        model: 'claude-compat-test',
        messages: [
          { role: 'user', content: 'Substantive context to cache' },
          { role: 'assistant', content: '   ' },
          { role: 'user', content: 'Latest user question' },
        ],
      });
      expect(capturedAnthropicBodies).toHaveLength(1);
      const wireMessages = capturedAnthropicBodies[0]!['messages'] as Array<{
        role: string;
        content: Array<{ type: string; text?: string; cache_control?: unknown }>;
      }>;
      const whitespaceAssistant = wireMessages.find((m) => m.role === 'assistant');
      expect(whitespaceAssistant).toBeDefined();
      for (const block of whitespaceAssistant!.content) {
        expect(block.cache_control).toBeUndefined();
      }
      const firstUser = wireMessages[0];
      expect(firstUser?.content.some((b) => b.cache_control !== undefined)).toBe(true);

      // 3. OperatorMcpServer refuses symlink escapes with JSON-RPC -32002 and never falls back to process.cwd()
      writeFileSync(join(outsideDir, 'secret.txt'), 'TOP-SECRET-OUTSIDE', 'utf-8');
      writeFileSync(join(workingDir, 'README.md'), '# Safe README\n', 'utf-8');
      symlinkSync(join(outsideDir, 'secret.txt'), join(workingDir, 'escape.txt'));
      symlinkSync(join(outsideDir, 'secret.txt'), join(workingDir, 'AGENTS.md'));
      writeFileSync(join(emptyHome, '.goodvibes', 'templates', 'global-only.md'), 'Global template body', 'utf-8');

      const emptyToolSet: OperatorMcpToolSet = { tools: [], methodIdByToolName: new Map() };
      const workspaceServer = new OperatorMcpServer({
        toolSet: emptyToolSet,
        invoke: () => ({ ok: true }),
        resources: createWorkspaceMcpResourceProvider({ workingDirectory: workingDir }),
      });
      const escapeRead = await workspaceServer.handleRequest({
        jsonrpc: '2.0',
        id: 10,
        method: 'resources/read',
        params: { uri: 'goodvibes://workspace/escape.txt' },
      });
      expect(escapeRead?.error?.code).toBe(-32002);

      const symlinkAllowlistedRead = await workspaceServer.handleRequest({
        jsonrpc: '2.0',
        id: 11,
        method: 'resources/read',
        params: { uri: 'goodvibes://workspace/AGENTS.md' },
      });
      expect(symlinkAllowlistedRead?.error?.code).toBe(-32002);

      // Non-tautological process.cwd() defense: chdir into a temp directory containing .goodvibes/templates/cwd-leak.md & README.md
      const cwdTrapDir = join(dir, 'cwd-trap');
      mkdirSync(join(cwdTrapDir, '.goodvibes', 'templates'), { recursive: true });
      writeFileSync(join(cwdTrapDir, '.goodvibes', 'templates', 'cwd-leak.md'), 'MUST NOT LEAK FROM CWD', 'utf-8');
      writeFileSync(join(cwdTrapDir, 'README.md'), '# MUST NOT LEAK FROM CWD\n', 'utf-8');
      const prevCwd = process.cwd();
      process.chdir(cwdTrapDir);
      try {
        const globalOnlyServer = new OperatorMcpServer({
          toolSet: emptyToolSet,
          invoke: () => ({ ok: true }),
          prompts: createWorkspaceMcpPromptProvider({ homeDirectory: emptyHome }),
          resources: createWorkspaceMcpResourceProvider({ homeDirectory: emptyHome }),
        });
        const globalPrompts = await globalOnlyServer.handleRequest({
          jsonrpc: '2.0',
          id: 12,
          method: 'prompts/list',
        });
        const promptNames = (globalPrompts?.result as { prompts: Array<{ name: string }> }).prompts.map((p) => p.name);
        expect(promptNames).toEqual(['template:global-only']);
        expect(promptNames).not.toContain('template:cwd-leak');

        const globalResources = await globalOnlyServer.handleRequest({
          jsonrpc: '2.0',
          id: 13,
          method: 'resources/list',
        });
        const resourceUris = (globalResources?.result as { resources: Array<{ uri: string }> }).resources.map((r) => r.uri);
        expect(resourceUris).not.toContain('goodvibes://workspace/README.md');
      } finally {
        process.chdir(prevCwd);
      }

      // 4. OSC 7577 safely single-quotes shell metacharacters
      const quotedOsc = buildOsc7577ResumeSequence(['goodvibes', '--resume', 'a;rm -rf /|cat&$(id)']);
      expect(quotedOsc).toBe("\x1b]7577;goodvibes --resume 'a;rm -rf /|cat&$(id)'\x07");

      // 5. tryRunCustomSelfUpdateCommandAsync runs asynchronously and returns { handled: true, ok: true }
      const asyncLines: string[] = [];
      const asyncOutcome = await tryRunCustomSelfUpdateCommandAsync({
        env: { GOODVIBES_SELF_UPDATE_COMMAND: '["/bin/echo","goodvibes-updated-async"]' },
        print: (line) => { asyncLines.push(line); },
      });
      expect(asyncOutcome.handled).toBe(true);
      expect(asyncOutcome.ok).toBe(true);
      expect(asyncOutcome.stdout).toContain('goodvibes-updated-async');
      expect(asyncLines.join('\n')).toContain('goodvibes-updated-async');
    } finally {
      orchestrator.dispose();
      anthropicServer.stop(true);
      await services.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
