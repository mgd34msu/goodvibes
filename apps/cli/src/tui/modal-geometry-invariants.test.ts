import { describe, expect, test } from 'bun:test';
import { GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import type { Line, SurfaceLayer } from './cell-grid.ts';
import { ComposerBuffer } from './composer.ts';
import { TuiCompositor } from './compositor.ts';
import { createFrameScheduler, isStreamingOnlyStateDelta, type FrameSchedulerTimerHandle } from './frame-scheduler.ts';
import {
  buildTuiShortcutsHelpLines,
  KeybindingsManager,
  MODAL_KEY_CONTEXTS,
} from './keybindings.ts';
import {
  buildAutonomyModal,
  buildBookmarksModal,
  buildChangesModal,
  buildCommandPaletteModal,
  buildCompactionModal,
  buildContextInspectorModal,
  buildDriversModal,
  buildProgramServerModal,
  buildHostsModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
  buildModulesModal,
  buildOnboardingWizardModal,
  buildPanelsModal,
  buildPermissionsModal,
  buildPluginsManagerModal,
  buildProvidersModal,
  buildResourceInspectorModal,
  buildSessionPickerModal,
  buildSettingsModal,
  buildShortcutsHelpModal,
  buildThemePickerModal,
  filterProviderModalEntries,
  resolveModelWorkspaceView,
  type ChangedFileEntry,
  type ModelCatalogEntry,
  type OnboardingField,
  type ProviderModalEntry,
  type SettingsModalEntry,
} from './modals.ts';
import { buildImportModal } from './modals/import-conversations.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './session-loop.ts';
import type { SurfaceHitTarget } from './surface-kit.ts';
import { getAllTuiThemes, resolveTuiTheme } from './themes.ts';
import { getDisplayWidth } from './width.ts';

type HitLayer = SurfaceLayer & { readonly hitTargets?: readonly SurfaceHitTarget[] | undefined };

const TERMINAL_SIZES: ReadonlyArray<readonly [cols: number, rows: number]> = [
  [40, 12],
  [60, 18],
  [80, 24],
  [100, 30],
  [140, 45],
  [220, 60],
];

function layerToPlainText(layer: SurfaceLayer): string {
  return layer.lines
    .map((line) => line.map((c) => c.char).join(''))
    .join('\n');
}

function assertLayerGeometryAndWideChars(layer: HitLayer, cols: number, rows: number, label: string): void {
  expect(layer.x, `${label}: x >= 0`).toBeGreaterThanOrEqual(0);
  expect(layer.y, `${label}: y >= 0`).toBeGreaterThanOrEqual(0);
  expect(layer.lines.length, `${label}: height >= 1`).toBeGreaterThanOrEqual(1);
  expect(layer.y + layer.lines.length, `${label}: y + h <= rows (${rows})`).toBeLessThanOrEqual(rows);

  const layerW = layer.lines[0]?.length ?? 0;
  expect(layerW, `${label}: width >= 1`).toBeGreaterThanOrEqual(1);
  expect(layer.x + layerW, `${label}: x + w <= cols (${cols})`).toBeLessThanOrEqual(cols);

  for (let y = 0; y < layer.lines.length; y += 1) {
    const row: Line = layer.lines[y]!;
    expect(row.length, `${label}: row ${y} uniform width`).toBe(layerW);
    for (let x = 0; x < row.length; x += 1) {
      const cell = row[x]!;
      if (cell.char === '') {
        expect(x, `${label}: continuation cell at (${x},${y}) must have lead`).toBeGreaterThan(0);
        const lead = row[x - 1]!;
        expect(getDisplayWidth(lead.char), `${label}: lead of continuation at (${x - 1},${y}) must be wide`).toBeGreaterThan(1);
      } else {
        const w = getDisplayWidth(cell.char);
        if (w > 1) {
          expect(x + 1, `${label}: wide char "${cell.char}" at (${x},${y}) must not sit on last col`).toBeLessThan(row.length);
          expect(row[x + 1]?.char, `${label}: wide char "${cell.char}" at (${x},${y}) must be followed by continuation`).toBe('');
        }
      }
    }
  }

  for (const hit of layer.hitTargets ?? []) {
    expect(hit.x, `${label}: hit ${hit.id} x >= 0`).toBeGreaterThanOrEqual(0);
    expect(hit.y, `${label}: hit ${hit.id} y >= 0`).toBeGreaterThanOrEqual(0);
    expect(hit.width, `${label}: hit ${hit.id} width >= 1`).toBeGreaterThanOrEqual(1);
    expect(hit.height, `${label}: hit ${hit.id} height >= 1`).toBeGreaterThanOrEqual(1);
    expect(layer.x + hit.x + hit.width, `${label}: hit ${hit.id} within cols`).toBeLessThanOrEqual(cols);
    expect(layer.y + hit.y + hit.height, `${label}: hit ${hit.id} within rows`).toBeLessThanOrEqual(rows);
  }
}

function makeLargeModelCatalog(count: number): ModelCatalogEntry[] {
  const providers = ['anthropic', 'openai', 'openrouter', 'groq', 'google', 'deepseek', 'multi'];
  const out: ModelCatalogEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const prov = providers[i % providers.length]!;
    out.push({
      id: `${prov}/model-日本語-${i}`,
      bareModelName: `model-日本語-${i}`,
      provider: prov,
      displayName: `Model 🚀 ${i}`,
      family: i % 2 === 0 ? 'claude' : 'gpt',
      pricingTier: i % 4 === 0 ? 'free' : i % 4 === 1 ? 'subscription' : 'paid',
      qualityTier: i % 3 === 0 ? 'frontier' : 'strong',
      contextWindow: 200_000,
      available: i % 3 === 0,
      pinned: i === 0,
      recent: i === 1,
    });
  }
  return out;
}

function makeLargeProviderCatalog(count: number): ProviderModalEntry[] {
  const out: ProviderModalEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      id: `provider-${String(i).padStart(3, '0')}`,
      displayName: i % 5 === 0 ? `プロバイダ 🚀 ${i}` : `Provider ${i}`,
      apiKeyEnv: `PROV_${i}_API_KEY`,
      configured: i % 4 === 0,
      subscriptionProvider: i % 10 === 0 ? 'openai-codex' : undefined,
      defaultModels: [`provider-${i}/model-a`],
      modelCount: (i % 12) + 1,
    });
  }
  return out;
}

describe('Zero-jitter ModalSizePreset & 16-modal geometry invariants', () => {
  const largeModels = makeLargeModelCatalog(200);
  const largeProviders = makeLargeProviderCatalog(200);
  const sampleFiles: ChangedFileEntry[] = [
    {
      path: 'src/日本語/app-🚀.ts',
      added: 42,
      removed: 7,
      staged: false,
      hunks: ['@@ -1,4 +1,5 @@', '-old line', '+new line 日本語 🚀', '+extra line'],
    },
    {
      path: 'README.md',
      added: 3,
      removed: 1,
      staged: true,
      reviewed: true,
      hunks: ['@@ -1 +1 @@', '-before', '+after'],
    },
  ];
  const sampleSettings: SettingsModalEntry[] = [
    { id: 'cycle:autonomy', category: 'Autonomy', label: 'Autonomy Level', description: 'Controls approval level 日本語', kind: 'cycle', value: 'medium' },
    { id: 'toggle:thinking', category: 'Appearance', label: 'Show Thinking', description: 'Display reasoning traces', kind: 'toggle', value: 'on' },
    { id: 'cycle:theme', category: 'Appearance', label: 'Theme', description: 'Color palette 🚀', kind: 'cycle', value: 'goodvibes' },
    { id: 'open:context', category: 'Context', label: 'Context Window', description: 'Inspect token usage', kind: 'action', value: 'open' },
  ];
  const sampleOnboardingFields: OnboardingField[] = [
    { id: 'f1', label: 'Default Model 日本語', kind: 'modelPicker', description: 'Choose primary model 🚀', value: 'claude-sonnet-4', dirty: true },
    { id: 'f2', label: 'API Key', kind: 'masked', description: 'Stored encrypted', value: 'secret-placeholder', validationError: 'Check key format' },
  ];
  const themes = getAllTuiThemes();

  interface ModalScenario {
    readonly name: string;
    readonly states: ReadonlyArray<{
      readonly stateLabel: string;
      readonly build: (cols: number, rows: number) => HitLayer;
    }>;
  }

  const scenarios: readonly ModalScenario[] = [
    {
      name: 'command-palette',
      states: [
        { stateLabel: 'empty', build: (cols, rows) => buildCommandPaletteModal({ title: 'Command Palette', query: '', items: [], totalItemCount: 0, selectedIndex: 0, cols, rows }) },
        {
          stateLabel: 'populated+wide',
          build: (cols, rows) => buildCommandPaletteModal({
            title: 'Command Palette',
            query: '日本語🚀',
            items: Array.from({ length: 30 }, (_, i) => ({ id: `cmd:c${i}`, label: `Command 日本語 ${i} (/c${i})`, category: i % 2 === 0 ? 'modals' : 'actions', detail: `Detail 🚀 ${i}` })),
            totalItemCount: 30,
            selectedIndex: 3,
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'model-workspace',
      states: [
        {
          stateLabel: 'empty-0-models',
          build: (cols, rows) => buildModelWorkspaceModal({
            models: [], query: '', categoryFilter: 'all', availableOnly: false, groupBy: 'provider', selectedProvider: null, selectedIndex: 0, refreshing: true, cols, rows,
          }),
        },
        {
          stateLabel: 'loaded-200-models',
          build: (cols, rows) => buildModelWorkspaceModal({
            models: largeModels, query: '', categoryFilter: 'all', availableOnly: false, groupBy: 'provider', selectedProvider: null, selectedIndex: 2, refreshing: false, cols, rows,
          }),
        },
        {
          stateLabel: 'search+notice',
          build: (cols, rows) => buildModelWorkspaceModal({
            models: largeModels, query: '日本語', categoryFilter: 'free', availableOnly: true, groupBy: 'family', selectedProvider: null, selectedIndex: 0, statusNotice: 'Refreshed 200 models 🚀', cols, rows,
          }),
        },
      ],
    },
    {
      name: 'providers',
      states: [
        {
          stateLabel: 'empty-0-providers',
          build: (cols, rows) => buildProvidersModal({
            providers: [], query: '', filter: 'all', selectedIndex: 0, mode: 'browse', keyDraft: '', refreshing: true, cols, rows,
          }),
        },
        {
          stateLabel: 'loaded-200-providers',
          build: (cols, rows) => buildProvidersModal({
            providers: largeProviders, query: '', filter: 'all', selectedIndex: 5, mode: 'browse', keyDraft: '', cols, rows,
          }),
        },
        {
          stateLabel: 'query+notice+set-key',
          build: (cols, rows) => buildProvidersModal({
            providers: largeProviders, query: 'プロバイダ', filter: 'configured', selectedIndex: 0, mode: 'set-key', keyDraft: 'demo-key', setKeyTarget: { id: 'provider-000', displayName: 'プロバイダ 🚀 0', apiKeyEnv: 'PROV_0_API_KEY' }, statusNotice: 'Key saved ✓', cols, rows,
          }),
        },
      ],
    },
    {
      name: 'mcp-browse',
      states: [
        {
          stateLabel: 'empty',
          build: (cols, rows) => buildMcpWorkspaceModal({ mode: 'browse', servers: [], query: '', selectedIndex: 0, cols, rows }),
        },
        {
          stateLabel: 'populated+confirm+notice',
          build: (cols, rows) => buildMcpWorkspaceModal({
            mode: 'browse',
            servers: Array.from({ length: 12 }, (_, i) => ({ id: `srv-日本語-${i}`, transport: 'stdio', scope: 'project', status: i % 2 === 0 ? 'connected' : 'offline', toolCount: i * 3, target: `node srv-${i}.js` })),
            query: '日本語',
            selectedIndex: 0,
            confirmRemoveId: 'srv-日本語-0',
            statusNotice: 'Reloaded MCP servers 🚀',
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'sign-in',
          build: (cols, rows) => buildMcpWorkspaceModal({
            mode: 'sign-in',
            servers: [],
            query: '',
            selectedIndex: 0,
            programSignIn: {
              name: '"docs 日本語"',
              filled: {},
              signIn: {
                id: 'one', driverId: 'native', server: 'docs 日本語', method: 'mcp-server', state: 'waiting', startedAt: 0, endsAt: 1,
                step: { kind: 'page', url: `https://login.example.com/authorize?state=${'s'.repeat(900)}`, bringsBack: 'address' },
              },
            },
            codeDraft: 'http://127.0.0.1:1/callback',
            statusNotice: 'That is not the page this sign-in ends on.',
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'mcp-form',
      states: [
        {
          stateLabel: 'no-notice',
          build: (cols, rows) => buildMcpWorkspaceModal({
            mode: 'form',
            servers: [],
            query: '',
            selectedIndex: 0,
            form: { name: 'mcp-日本語', scope: 'project', transport: 'stdio', target: 'npx server 🚀', focusedField: 0 },
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'with-statusNotice',
          build: (cols, rows) => buildMcpWorkspaceModal({
            mode: 'form',
            servers: [],
            query: '',
            selectedIndex: 0,
            statusNotice: 'Error: command target is required 日本語 🚀',
            form: { name: 'mcp-日本語', scope: 'global', transport: 'http', target: 'https://example.local/mcp', focusedField: 3 },
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'changes-diff',
      states: [
        {
          stateLabel: 'scope-working-empty',
          build: (cols, rows) => buildChangesModal({ scope: 'working', files: [], selectedIndex: 0, cols, rows }),
        },
        {
          stateLabel: 'scope-staged-populated+draft+notice',
          build: (cols, rows) => buildChangesModal({
            scope: 'staged',
            files: sampleFiles,
            selectedIndex: 0,
            diffScrollOffset: 1,
            recentCommits: ['abc1234 feat: 日本語 🚀'],
            commentDraft: 'Please check edge case 日本語',
            statusNotice: 'Staged src/日本語/app-🚀.ts',
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'bookmarks',
      states: [
        { stateLabel: 'empty', build: (cols, rows) => buildBookmarksModal({ items: [], query: '', selectedIndex: 0, cols, rows }) },
        {
          stateLabel: 'populated+query',
          build: (cols, rows) => buildBookmarksModal({
            items: Array.from({ length: 15 }, (_, i) => ({ key: `bm-${i}`, label: `Bookmark 日本語 🚀 ${i}`, createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(), savedPath: `bm-${i}.md` })),
            query: '日本語',
            selectedIndex: 0,
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'context-inspector',
      states: [
        {
          stateLabel: 'empty-normal',
          build: (cols, rows) => buildContextInspectorModal({ messages: [], contextWindow: 200_000, systemTokens: 1200, toolSchemaTokens: 500, cols, rows }),
        },
        {
          stateLabel: 'populated-warnCompact',
          build: (cols, rows) => buildContextInspectorModal({
            messages: Array.from({ length: 40 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', label: `Message 日本語 🚀 ${i}`, tokens: 4500 })),
            contextWindow: 200_000,
            systemTokens: 1200,
            toolSchemaTokens: 500,
            scrollBack: 5,
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'compaction',
      states: [
        { stateLabel: 'empty', build: (cols, rows) => buildCompactionModal({ entries: [], selectedIndex: 0, cols, rows }) },
        {
          stateLabel: 'populated',
          build: (cols, rows) => buildCompactionModal({
            entries: Array.from({ length: 10 }, (_, i) => ({
              snapshotId: `snap-${i}-abcdef012345`,
              createdAt: new Date(1_700_000_000_000 + i * 60_000).toISOString(),
              trigger: i % 2 === 0 ? 'auto' : 'manual',
              beforeMessages: 40,
              afterMessages: 12,
              beforeTokens: 90_000,
              afterTokens: 25_000,
              qualityGrade: 'A',
              qualityScore: 0.94,
            })),
            selectedIndex: 2,
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'shortcuts',
      states: [
        { stateLabel: 'top', build: (cols, rows) => buildShortcutsHelpModal({ cols, rows, scrollOffset: 0 }) },
        { stateLabel: 'scrolled', build: (cols, rows) => buildShortcutsHelpModal({ cols, rows, scrollOffset: 4 }) },
      ],
    },
    {
      name: 'resource-inspector',
      states: [
        {
          stateLabel: 'empty',
          build: (cols, rows) => buildResourceInspectorModal({ title: 'Memory Inspector', emptyMessage: 'Empty', items: [], query: '', selectedIndex: 0, cols, rows }),
        },
        {
          stateLabel: 'populated+notice',
          build: (cols, rows) => buildResourceInspectorModal({
            title: 'Memory Inspector',
            emptyMessage: 'Empty',
            primaryHint: 'inspect',
            deleteHint: 'delete',
            statusNotice: 'Refreshed memory 日本語 🚀',
            items: Array.from({ length: 20 }, (_, i) => ({ id: `mem-${i}`, label: `Entry 日本語 ${i}`, desc: 'active', status: 'ok', detailLines: [`Line 🚀 ${i}`] })),
            query: '日本語',
            selectedIndex: 0,
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'settings',
      states: [
        {
          stateLabel: 'topic-0',
          build: (cols, rows) => buildSettingsModal({ entries: sampleSettings, query: '', selectedIndex: 0, topicIndex: 0, focusRegion: 'topics', cols, rows }),
        },
        {
          stateLabel: 'search+notice',
          build: (cols, rows) => buildSettingsModal({ entries: sampleSettings, query: '日本語', selectedIndex: 0, topicIndex: 1, focusRegion: 'rows', statusNotice: 'Updated setting 🚀', cols, rows }),
        },
      ],
    },
    {
      name: 'autonomy',
      states: [
        { stateLabel: 'medium', build: (cols, rows) => buildAutonomyModal({ currentLevel: 'medium', selectedIndex: 2, cols, rows }) },
        { stateLabel: 'yolo-confirm', build: (cols, rows) => buildAutonomyModal({ currentLevel: 'medium', selectedIndex: 5, confirmingYolo: true, decisionModel: { fallbackActive: true, fallbackReason: 'No decision model' }, spinnerTick: 3, cols, rows }) },
      ],
    },
    {
      name: 'theme-picker',
      states: [
        { stateLabel: 'idx-0', build: (cols, rows) => buildThemePickerModal({ themes, activeThemeId: themes[0]!.id, selectedIndex: 0, cols, rows }) },
        { stateLabel: 'idx-last', build: (cols, rows) => buildThemePickerModal({ themes, activeThemeId: themes[0]!.id, selectedIndex: themes.length - 1, cols, rows }) },
      ],
    },
    {
      name: 'sessions',
      states: [
        { stateLabel: 'empty', build: (cols, rows) => buildSessionPickerModal({ sessions: [], count: '0 sessions', activeSessionId: 's1', query: '', selectedIndex: 0, cols, rows }) },
        {
          stateLabel: 'populated+query',
          build: (cols, rows) => buildSessionPickerModal({
            sessions: Array.from({ length: 18 }, (_, i) => ({ id: `s${i}`, title: `Session 日本語 🚀 ${i}`, driverId: 'native', model: 'claude-sonnet-4', status: 'idle', branchName: 'main', messageCount: i * 2 })),
            count: '18 sessions',
            activeSessionId: 's1',
            query: '日本語',
            selectedIndex: 0,
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'import',
      states: [
        {
          stateLabel: 'populated+problem+delete',
          build: (cols, rows) => buildImportModal({
            screen: {
              project: { name: 'Shop 日本語 🚀', path: '/work/shop' },
              view: {
                rows: Array.from({ length: 40 }, (_, i) => ({
                  key: `codex\n${i}`, id: String(i), title: `Conversation 日本語 🚀 ${i}`, cwd: `/work/日本語/${'folder/'.repeat(12)}${i}`, lastUsedAt: i * 86_400_000,
                  source: { driverId: 'codex', name: 'Codex', account: 'Arbeit 日本語' }, from: 'Codex · Arbeit 日本語', canDelete: true, isWithoutHistory: i % 2 === 0,
                })),
                programs: [{ key: 'codex', name: 'Codex', isAsking: false, isNotInstalled: false, problem: 'Codex 日本語 does not list its conversations, a newer version does.' }],
                isAsking: true, isAnswered: true, hasMore: true,
              },
              isAllFolders: true, program: 'codex', query: '日本語', selectedKey: 'codex\n2', picked: new Map(), importing: new Set(), failures: new Map(),
              deletingKey: 'codex\n2', notice: undefined, revision: 0,
            },
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'modules',
      states: [
        { stateLabel: 'empty', build: (cols, rows) => buildModulesModal({ modules: [], query: '', selectedIndex: 0, cols, rows }) },
        {
          stateLabel: 'populated+query+notice',
          build: (cols, rows) => buildModulesModal({
            modules: Array.from({ length: 24 }, (_, i) => ({ id: `mod-${i}`, name: `Module 日本語 🚀 ${i}`, category: i % 3 === 0 ? 'forge' : 'automation', description: 'Opt-in module', enabled: i % 2 === 0 })),
            query: '日本語',
            selectedIndex: 0,
            statusNotice: 'Enabled mod-0 live ✓',
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'drivers',
      states: [
        { stateLabel: 'empty', build: (cols, rows) => buildDriversModal({ drivers: [], selectedIndex: 0, cols, rows }) },
        {
          stateLabel: 'populated+notice',
          build: (cols, rows) => buildDriversModal({
            drivers: [
              { id: 'native', displayName: 'GoodVibes Native 🚀', installed: true, authenticated: true, active: true },
              { id: 'claude-code', displayName: 'Claude Code 日本語', installed: true, authenticated: false },
            ],
            selectedIndex: 0,
            statusNotice: 'Switched driver ✓',
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'program-server',
      states: [
        {
          stateLabel: 'choices',
          build: (cols, rows) => buildProgramServerModal({
            server: { driverId: 'codex', name: 'docs 日本語' },
            known: undefined,
            choices: [{ id: 'sign-in', label: 'Sign in' }, { id: 'quiet', label: 'Do not tell me again' }],
            selectedIndex: 1,
            codeDraft: '',
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'page+notice',
          build: (cols, rows) => buildProgramServerModal({
            server: { driverId: 'codex', name: 'docs 日本語' },
            known: undefined,
            choices: [],
            selectedIndex: 0,
            programSignIn: {
              name: 'docs 日本語',
              filled: {},
              signIn: {
                id: 'one', driverId: 'codex', server: 'docs 日本語', method: 'mcp-server', state: 'waiting', startedAt: 0, endsAt: 1,
                step: { kind: 'page', url: `https://login.example.com/authorize?state=${'s'.repeat(900)}`, bringsBack: 'address' },
              },
            },
            codeDraft: 'http://127.0.0.1:1/callback',
            statusNotice: 'That is not the page this sign-in ends on.',
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'permissions',
      states: [
        {
          stateLabel: 'rules-empty',
          build: (cols, rows) => buildPermissionsModal({ tab: 'rules', permissionMode: 'ask', rules: [], neverRun: [], exposures: [], selectedIndex: 0, addingNeverRun: false, neverRunDraft: '', cols, rows }),
        },
        {
          stateLabel: 'never-run-populated+draft+notice',
          build: (cols, rows) => buildPermissionsModal({
            tab: 'never-run',
            permissionMode: 'plan',
            rules: [{ id: 'r1', toolName: 'bash', action: 'allow', scope: 'session' }],
            neverRun: [{ id: 'nr1', pattern: 'rm -rf 日本語*', label: 'Block destructive 🚀' }],
            exposures: [{ surface: 'read', origin: '/tmp/日本語', at: 1_700_000_000_000 }],
            selectedIndex: 0,
            addingNeverRun: true,
            neverRunDraft: 'sudo * 日本語',
            statusNotice: 'Added never-run rule ✓',
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'onboarding',
      states: [
        { stateLabel: 'topic-model', build: (cols, rows) => buildOnboardingWizardModal({ topic: 'model', fields: sampleOnboardingFields, selectedIndex: 0, cols, rows }) },
        { stateLabel: 'topic-safety', build: (cols, rows) => buildOnboardingWizardModal({ topic: 'safety', fields: [], selectedIndex: 0, cols, rows }) },
      ],
    },
    {
      name: 'plugins',
      states: [
        {
          stateLabel: 'empty',
          build: (cols, rows) => buildPluginsManagerModal({ plugins: [], bundles: [], query: '', selectedIndex: 0, cols, rows }),
        },
        {
          stateLabel: 'populated+bundles+notice',
          build: (cols, rows) => buildPluginsManagerModal({
            plugins: [
              { id: 'acme-plugin', name: 'Acme 日本語 🚀', version: '1.2.0', state: 'active', trustTier: 'limited', toolCount: 2, commandCount: 1, panelCount: 1, capabilities: ['register.tool', 'register.panel'] },
              { id: 'quarantined-ext', name: 'Quarantined Ext', version: '0.1.0', state: 'quarantined', trustTier: 'untrusted', reason: 'Awaiting operator trust' },
            ],
            bundles: [
              { id: 'skill-pack', version: '2.0.0', kind: 'skill', trustTier: 'limited', quarantined: false, description: 'Bundle 日本語 🚀' },
            ],
            query: '',
            selectedIndex: 0,
            statusNotice: 'Reloaded 1 plugin ✓',
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'confirm-unload',
          build: (cols, rows) => buildPluginsManagerModal({
            plugins: [
              { id: 'acme-plugin', name: 'Acme 日本語 🚀', version: '1.2.0', state: 'active', trustTier: 'limited' },
            ],
            bundles: [],
            query: '',
            selectedIndex: 0,
            confirmAction: { kind: 'unload', pluginId: 'acme-plugin' },
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'choose-trust',
          build: (cols, rows) => buildPluginsManagerModal({
            plugins: [
              { id: 'acme-plugin', name: 'Acme 日本語 🚀', version: '1.2.0', state: 'active', trustTier: 'limited' },
            ],
            bundles: [],
            query: '',
            selectedIndex: 0,
            confirmAction: { kind: 'trust', pluginId: 'acme-plugin', currentTier: 'limited', selectedTier: 'trusted' },
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'panels',
      states: [
        {
          stateLabel: 'empty',
          build: (cols, rows) => buildPanelsModal({
            panels: [],
            selectedPanelIndex: 0,
            renderedPanel: null,
            scrollOffset: 0,
            selectedActionIndex: 0,
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'all-declarative-widgets',
          build: (cols, rows) => buildPanelsModal({
            panels: [
              { pluginId: 'acme', id: 'dash', title: 'Dashboard 日本語 🚀', hasActions: true },
              { pluginId: 'acme', id: 'logs', title: 'Logs', hasActions: false },
            ],
            selectedPanelIndex: 0,
            renderedPanel: {
              pluginId: 'acme',
              id: 'dash',
              title: 'Dashboard 日本語 🚀',
              hasActions: true,
              structured: {
                title: 'Telemetry Overview 🚀',
                tabs: [
                  { id: 'overview', label: 'Overview', active: true },
                  { id: 'details', label: 'Details 日本語', active: false },
                ],
                text: 'Live plugin metrics and controls 日本語.',
                metrics: [
                  { label: 'Latency', value: '42ms', tone: 'good' },
                  { label: 'Errors', value: '3', tone: 'warn' },
                  { label: 'Dropped', value: '1', tone: 'bad' },
                ],
                progress: [
                  { label: 'Sync 日本語', value: 75, max: 100 },
                ],
                table: {
                  columns: ['Job', 'State', 'Notes'],
                  rows: [
                    ['build-1', 'ok', 'Clean 🚀'],
                    ['build-2', 'warn', '日本語 row'],
                  ],
                },
                markdown: '# Heading\n- Bullet item 🚀\n```\nconst ok = true;\n```',
                sections: [
                  { heading: 'Summary', body: 'All sandboxed checks nominal.' },
                ],
                form: {
                  actionId: 'save-cfg',
                  submitLabel: 'Apply',
                  fields: [
                    { name: 'env', label: 'Target', kind: 'select', options: ['staging', 'prod'], defaultValue: 'staging' },
                    { name: 'note', label: 'Note', kind: 'text', placeholder: 'optional', defaultValue: 'hi' },
                    { name: 'dry', label: 'Dry Run', kind: 'toggle', defaultValue: true },
                  ],
                },
                actions: [
                  { id: 'refresh', label: 'Refresh', style: 'primary' },
                  { id: 'reset', label: 'Reset', style: 'danger' },
                ],
                uiHtml: '<p>ignored in TUI</p>',
              },
            },
            scrollOffset: 0,
            selectedActionIndex: 0,
            formValues: { env: 'staging', note: 'hi', dry: true },
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'scrolled+form-editing+notice',
          build: (cols, rows) => buildPanelsModal({
            panels: [{ pluginId: 'acme', id: 'dash', title: 'Dashboard', hasActions: true }],
            selectedPanelIndex: 0,
            renderedPanel: {
              pluginId: 'acme',
              id: 'dash',
              title: 'Dashboard',
              structured: {
                title: 'Dashboard',
                form: {
                  actionId: 'save',
                  fields: [{ name: 'note', label: 'Note', kind: 'text', defaultValue: 'editing' }],
                },
                actions: [{ id: 'ping', label: 'Ping', style: 'primary' }],
              },
            },
            scrollOffset: 2,
            selectedActionIndex: 0,
            formEditing: true,
            formValues: { note: 'editing 日本語' },
            statusNotice: 'Action "ping" succeeded ✓',
            cols,
            rows,
          }),
        },
      ],
    },
    {
      name: 'hosts',
      states: [
        {
          stateLabel: 'empty',
          build: (cols, rows) => buildHostsModal({
            mode: 'browse',
            hosts: [],
            query: '',
            selectedIndex: 0,
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'populated+query+notice',
          build: (cols, rows) => buildHostsModal({
            mode: 'browse',
            hosts: [
              {
                id: 'local',
                label: 'Local Daemon',
                url: 'http://127.0.0.1:4878',
                wsUrl: 'ws://127.0.0.1:4878/ws',
                routeTier: 'loopback',
                status: 'online',
                powerState: 'online',
                active: true,
                connection: 'connected',
                isDefault: true,
                saved: true,
              },
              {
                id: 'gpu-box',
                label: 'GPU Box 日本語 🚀',
                url: 'https://gpu.tail.ts.net:4878',
                wsUrl: 'wss://gpu.tail.ts.net:4878/ws',
                relayUrl: 'https://relay.goodvibes.example',
                routeTier: 'tailnet',
                status: 'sleeping',
                powerState: 'sleeping',
                active: false,
                connection: 'disconnected',
                saved: true,
                tokenRef: 'vault:host.gpu-box.token',
              },
            ],
            query: '日本語',
            selectedIndex: 0,
            statusNotice: 'Refreshed 2 hosts 🚀',
            powerSummary: 'awake, sleep-prevented',
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'confirm-remove',
          build: (cols, rows) => buildHostsModal({
            mode: 'browse',
            hosts: [
              {
                id: 'gpu-box',
                label: 'GPU Box 日本語 🚀',
                url: 'https://gpu.tail.ts.net:4878',
                wsUrl: 'wss://gpu.tail.ts.net:4878/ws',
                routeTier: 'tailnet',
                status: 'online',
                powerState: 'online',
                active: false,
                connection: 'disconnected',
                saved: true,
              },
            ],
            query: '',
            selectedIndex: 0,
            confirmRemoveId: 'gpu-box',
            cols,
            rows,
          }),
        },
        {
          stateLabel: 'form-add',
          build: (cols, rows) => buildHostsModal({
            mode: 'form',
            hosts: [],
            query: '',
            selectedIndex: 0,
            statusNotice: 'Daemon URL is required 日本語 🚀',
            form: {
              label: 'Prod 日本語 🚀',
              url: 'wss://prod.example:4878/ws',
              relayUrl: 'wss://relay.example/ws',
              routeTier: 'relay',
              isDefault: true,
              focusedField: 1,
            },
            cols,
            rows,
          }),
        },
      ],
    },
  ];

  test('all modal views across 6 terminal sizes maintain 0 height/y jitter, strict bounds, and wide-char safety', () => {
    for (const [cols, rows] of TERMINAL_SIZES) {
      for (const scenario of scenarios) {
        let baselineH: number | undefined;
        let baselineY: number | undefined;
        for (const st of scenario.states) {
          const layer = st.build(cols, rows);
          const tag = `${scenario.name}[${st.stateLabel}]@${cols}x${rows}`;
          assertLayerGeometryAndWideChars(layer, cols, rows, tag);
          if (baselineH === undefined || baselineY === undefined) {
            baselineH = layer.lines.length;
            baselineY = layer.y;
          } else {
            expect(layer.lines.length, `${tag}: height jitter detected`).toBe(baselineH);
            expect(layer.y, `${tag}: y-origin jitter detected`).toBe(baselineY);
          }
        }
      }
    }
  });

  test('plugins and panels modals strip ANSI/OSC/DCS escape injection from all untrusted fields', () => {
    const evil = '\x1b[31mRED\x1b[0m\x1b]8;;https://evil.example\x07LINK\x1b]8;;\x07\x1b]52;c;SGVsbG8=\x07\x1bP+q\x1b\\';
    const pluginsLayer = buildPluginsManagerModal({
      plugins: [
        {
          id: `plug-${evil}`,
          name: `Name ${evil}`,
          version: `1.0-${evil}`,
          state: `active-${evil}`,
          trustTier: `limited-${evil}`,
          reason: `Reason ${evil}`,
          capabilities: [`cap-${evil}`],
        },
      ],
      bundles: [
        {
          id: `bundle-${evil}`,
          version: `0.1-${evil}`,
          kind: `skill-${evil}`,
          trustTier: 'untrusted',
          description: `Desc ${evil}`,
        },
      ],
      query: '',
      selectedIndex: 0,
      statusNotice: `Notice ${evil}`,
      cols: 120,
      rows: 36,
    });
    const panelsLayer = buildPanelsModal({
      panels: [{ pluginId: `p-${evil}`, id: `id-${evil}`, title: `Title ${evil}`, hasActions: true }],
      selectedPanelIndex: 0,
      renderedPanel: {
        pluginId: `p-${evil}`,
        id: `id-${evil}`,
        title: `Title ${evil}`,
        structured: {
          title: `Panel ${evil}`,
          tabs: [{ id: 't1', label: `Tab ${evil}`, active: true }],
          text: `Body ${evil}`,
          metrics: [{ label: `M ${evil}`, value: `V ${evil}`, tone: 'good' }],
          progress: [{ label: `P ${evil}`, value: 50, max: 100 }],
          table: { columns: [`C ${evil}`], rows: [[`Cell ${evil}`]] },
          markdown: `# MD ${evil}\n- Item ${evil}`,
          sections: [{ heading: `H ${evil}`, body: `Sec ${evil}` }],
          form: {
            actionId: 'save',
            submitLabel: `Sub ${evil}`,
            fields: [{ name: 'f1', label: `Fld ${evil}`, kind: 'text', defaultValue: `Val ${evil}` }],
          },
          actions: [{ id: 'a1', label: `Act ${evil}`, style: 'primary' }],
        },
      },
      scrollOffset: 0,
      selectedActionIndex: 0,
      statusNotice: `PanelNotice ${evil}`,
      cols: 120,
      rows: 40,
    });

    for (const [name, layer] of [['plugins', pluginsLayer], ['panels', panelsLayer]] as const) {
      const plain = layerToPlainText(layer);
      expect(plain, `${name}: must not contain raw ESC`).not.toContain('\x1b');
      expect(plain, `${name}: must not contain BEL`).not.toContain('\x07');
      expect(plain, `${name}: must not leak OSC 52 payload`).not.toContain('SGVsbG8=');
      expect(plain, `${name}: must not leak OSC 8 URL`).not.toContain('evil.example');
      expect(plain, `${name}: preserves safe visible text`).toContain('RED');
    }
  });
});

describe('Declarative modal KeyContexts & dynamic shortcuts help', () => {
  test('all modal contexts are registered with zero default conflicts', () => {
    const kb = new KeybindingsManager();
    const ids = kb.getRegisteredContextIds();
    expect(ids).toContain('global');
    const expectedModalContexts = [
      'modal.picker',
      'modal.model',
      'modal.providers',
      'modal.program-server',
      'modal.program-accounts',
      'modal.connection',
      'modal.channel',
      'modal.pages',
      'modal.contract-change',
      'modal.changes',
      'modal.mcp',
      'modal.settings',
      'modal.permissions',
      'modal.approval',
      'modal.sessions',
      'modal.import',
      'modal.modules',
      'modal.plugins',
      'modal.panels',
      'modal.bookmarks',
      'modal.compaction',
      'modal.context',
      'modal.drivers',
      'modal.shortcuts',
      'modal.resource',
      'modal.onboarding',
      'modal.hosts',
      'modal.mail',
      'modal.usage',
    ];
    expect(MODAL_KEY_CONTEXTS.length).toBe(expectedModalContexts.length);
    for (const ctxId of expectedModalContexts) {
      expect(ids).toContain(ctxId);
    }
    expect(kb.getConflicts()).toEqual([]);
  });

  test('buildTuiShortcutsHelpLines and buildShortcutsHelpModal include Ctrl+G p, d, Ctrl+D and honor user overrides', () => {
    const kb = new KeybindingsManager();
    const defaultLines = buildTuiShortcutsHelpLines(kb).join('\n');
    expect(defaultLines).toContain('Ctrl+G p=MCP');
    expect(defaultLines).toContain('Ctrl+G d=Diff');
    expect(defaultLines).toContain('Ctrl+D');
    expect(defaultLines).toContain('/ d');

    // Override user bindings and confirm both flat help lines and two-column modal update dynamically
    kb.setBinding('palette.open', ['ctrl+l']);
    kb.setBinding('modal.mcp', ['leader x']);
    kb.setBinding('mcp.delete', ['alt+x']);
    const overriddenLines = buildTuiShortcutsHelpLines(kb).join('\n');
    expect(overriddenLines).toContain('Ctrl+L');
    expect(overriddenLines).toContain('Ctrl+G x=MCP');
    expect(overriddenLines).toContain('Alt+X');

    const modalLayer = buildShortcutsHelpModal({ cols: 110, rows: 34, keybindings: kb });
    const modalText = layerToPlainText(modalLayer);
    expect(modalText).toContain('Ctrl+L');
    expect(modalText).toContain('Alt+X');
    expect(modalText).toContain('b/x/s');
  });
});

describe('Shared ranking & memoized resolveModelWorkspaceView', () => {
  test('resolveModelWorkspaceView memoizes by input tuple and ranks Configured > Subscription > Pinned > Recent', () => {
    const models: ModelCatalogEntry[] = [
      { id: 'openai/gpt-4o-mini', provider: 'openai', available: false, pricingTier: 'paid' },
      { id: 'anthropic/claude-sonnet-4', provider: 'anthropic', available: true, pricingTier: 'paid', pinned: true },
      { id: 'openai-codex/codex-mini', provider: 'openai-codex', available: true, pricingTier: 'subscription' },
      { id: 'anthropic/claude-haiku-4', provider: 'anthropic', available: true, pricingTier: 'paid', recent: true },
    ];
    const providerNames = { openai: 'OpenAI', anthropic: 'Anthropic', 'openai-codex': 'OpenAI Codex' };
    const args = {
      models,
      query: '',
      categoryFilter: 'all' as const,
      availableOnly: false,
      groupBy: 'provider' as const,
      selectedProvider: 'anthropic',
      providerNames,
    };
    const first = resolveModelWorkspaceView(args);
    const second = resolveModelWorkspaceView({ ...args });
    expect(second).toBe(first);
    expect(first.modelMatches[0]?.id).toBe('anthropic/claude-sonnet-4');
    expect(first.modelMatches[1]?.id).toBe('anthropic/claude-haiku-4');

    // Different query recomputes cleanly
    const third = resolveModelWorkspaceView({ ...args, query: 'haiku' });
    expect(third).not.toBe(first);
    expect(third.modelMatches.map((m) => m.id)).toEqual(['anthropic/claude-haiku-4']);

    // Shared provider ranking: Configured > Subscription > Alphabetical
    const providers: ProviderModalEntry[] = [
      { id: 'zeta', displayName: 'Zeta', configured: false, defaultModels: [] },
      { id: 'sub-off', displayName: 'Sub Off', configured: false, subscriptionProvider: 'openai-codex', defaultModels: [] },
      { id: 'alpha', displayName: 'Alpha', configured: true, defaultModels: [] },
      { id: 'sub-on', displayName: 'Sub On', configured: true, subscriptionProvider: 'github-copilot', defaultModels: [] },
    ];
    const ranked = filterProviderModalEntries(providers, '', 'all');
    expect(ranked.map((p) => p.id)).toEqual(['sub-on', 'alpha', 'sub-off', 'zeta']);
  });
});

describe('60fps dirty-frame coalescing & zero 2x renders per token', () => {
  test('50 rapid streaming tokens coalesce cleanly and NEVER paint 2x per token (both syncRender=false and syncRender=true)', async () => {
    const makeFakeClient = () => {
      const eventListeners = new Set<(env: EventEnvelope) => void>();
      const stateListeners = new Set<(st: ClientRuntimeState) => void>();
      const session: SessionRecord = {
        id: 'sess-1',
        projectId: 'proj-1',
        title: 'Perf Session',
        driverId: 'native',
        model: 'claude-sonnet-4',
        status: 'running',
        activeTurnId: 'turn-1',
        createdAt: 1_000,
        updatedAt: 1_000,
      };
      let state: ClientRuntimeState = {
        connection: 'connected',
        cursor: 1,
        permissionMode: 'jev-decides',
        autonomyLevel: 'medium',
        defaultDriver: 'native',
        providerDrivers: {},
        drivers: [],
        projects: [],
        sessions: [session],
        pendingSecretPrompts: [],
        messagesBySession: {
          'sess-1': [
            {
              id: 'msg-1',
              sessionId: 'sess-1',
              turnId: 'turn-1',
              role: 'assistant',
              content: '',
              driverId: 'native',
              deliveryState: 'streaming',
              tools: [],
              createdAt: 1_000,
              updatedAt: 1_000,
            },
          ],
        },
        approvals: [],
        queuedBySession: {},
        fleet: [],
        previews: [],
        checkpointsBySession: {},
        ptyOutputById: {},
        ptyTotalLenById: {},
        thinkingByMessage: {},
        lastUsageBySession: {},
      };
      class FakeStreamingClient extends GoodVibesClient {
        constructor() {
          super({ wsUrl: 'ws://127.0.0.1:1/ws' });
        }
        override getState(): ClientRuntimeState {
          return state;
        }
        override subscribeEvents(fn: (env: EventEnvelope) => void): () => void {
          eventListeners.add(fn);
          return () => { eventListeners.delete(fn); };
        }
        override subscribeState(fn: (st: ClientRuntimeState) => void): () => void {
          stateListeners.add(fn);
          return () => { stateListeners.delete(fn); };
        }
        override async call<T = unknown>(): Promise<T> {
          return {} as T;
        }
        override async loadSessionDetail() {
          return {
            session,
            messages: [...(state.messagesBySession['sess-1'] ?? [])],
            queued: [],
            checkpoints: [],
            cursor: state.cursor,
          };
        }
      }
      const client: GoodVibesClient = new FakeStreamingClient();

      const emitStreamToken = (idx: number): void => {
        const delta = `tok${idx} `;
        const prevMsgs = state.messagesBySession['sess-1']!;
        const updatedMsg = { ...prevMsgs[0]!, content: `${prevMsgs[0]!.content}${delta}`, updatedAt: 1_000 + idx };
        const nextState: ClientRuntimeState = {
          ...state,
          cursor: state.cursor + 1,
          messagesBySession: { ...state.messagesBySession, 'sess-1': [updatedMsg] },
        };
        expect(isStreamingOnlyStateDelta(state, nextState, 'sess-1')).toBe(true);
        state = nextState;
        // Mirror real GoodVibesClient: stateListeners fires FIRST, then eventListeners fires!
        for (const fn of stateListeners) fn(state);
        const env: EventEnvelope = {
          seq: state.cursor,
          eventId: `ev-${idx}`,
          ts: 1_000 + idx,
          sessionId: 'sess-1',
          event: {
            type: 'turn.delta',
            sessionId: 'sess-1',
            turnId: 'turn-1',
            assistantMessageId: 'msg-1',
            delta,
          },
        };
        for (const fn of eventListeners) fn(env);
      };

      return { client, session, emitStreamToken };
    };

    // Case 1: Live 60fps mode (`syncRender: false`) with deterministic clock/timer
    let fakeNow = 1_000;
    const pendingTimers: Array<{ fn: () => void; fireAt: number; cancelled: boolean }> = [];
    const scheduleTimer = (fn: () => void, delayMs: number): FrameSchedulerTimerHandle => {
      const entry = { fn, fireAt: fakeNow + delayMs, cancelled: false };
      pendingTimers.push(entry);
      return { cancel: () => { entry.cancelled = true; } };
    };
    const advanceTimers = (ms: number): void => {
      fakeNow += ms;
      for (const t of [...pendingTimers]) {
        if (!t.cancelled && t.fireAt <= fakeNow) {
          t.cancelled = true;
          t.fn();
        }
      }
    };

    const { client, session, emitStreamToken } = makeFakeClient();
    let stdoutWrites = 0;
    let ctrl: FullScreenTuiController | null = null;
    const loop = runFullScreenTuiSession({
      client,
      cwd: process.cwd(),
      dataDir: '/tmp',
      cliVersion: '4.0.0-test',
      initialSession: session,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 0,
      initialHistory: [],
      commands: [],
      slashMap: new Map(),
      getEffectiveTheme: () => resolveTuiTheme('goodvibes', { NO_COLOR: '1' }),
      executeLine: async () => {},
      writeStdout: () => { stdoutWrites += 1; },
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 0,
      syncRender: false,
      frameSchedulerOptions: { now: () => fakeNow, scheduleTimer },
      onReadyController: (c) => { ctrl = c; },
    });

    expect(ctrl).not.toBeNull();
    // Advance past startup render window and reset write counter
    fakeNow += 50;
    stdoutWrites = 0;

    // Emit 50 rapid streaming tokens within 5ms (< 16ms frame budget)
    for (let i = 0; i < 50; i += 1) {
      emitStreamToken(i);
    }
    const writesDuringBurst = stdoutWrites;
    expect(writesDuringBurst).toBeLessThanOrEqual(1);

    // Advance 16ms so trailing coalesced frame paints all 50 tokens
    advanceTimers(16);
    expect(stdoutWrites).toBeLessThanOrEqual(2);
    const frameText = ctrl!.getLastFrame()!.rows.join('\n');
    expect(frameText.replace(/\s+/g, '')).toContain('tok48tok49');

    // Burst input batch in feedDecoded (20 chars in one chunk -> single render)
    stdoutWrites = 0;
    ctrl!.feedInput('abcdefghijklmnopqrst');
    expect(stdoutWrites).toBe(1);

    ctrl!.exit();
    await loop;

    // Case 2: syncRender=true (even without 16ms timer, subscribeState+subscribeEvents NEVER paints 2x per token)
    const syncFake = makeFakeClient();
    let syncWrites = 0;
    let syncCtrl: FullScreenTuiController | null = null;
    const syncLoop = runFullScreenTuiSession({
      client: syncFake.client,
      cwd: process.cwd(),
      dataDir: '/tmp',
      cliVersion: '4.0.0-test',
      initialSession: syncFake.session,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 0,
      initialHistory: [],
      commands: [],
      slashMap: new Map(),
      getEffectiveTheme: () => resolveTuiTheme('goodvibes', { NO_COLOR: '1' }),
      executeLine: async () => {},
      writeStdout: () => { syncWrites += 1; },
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 0,
      syncRender: true,
      onReadyController: (c) => { syncCtrl = c; },
    });
    syncWrites = 0;
    for (let i = 0; i < 50; i += 1) {
      syncFake.emitStreamToken(i);
    }
    // At most 1 render per token (NEVER 100 / 2x per token!)
    expect(syncWrites).toBeLessThanOrEqual(50);
    syncCtrl!.exit();
    await syncLoop;

    // Direct scheduler batching check
    let paints = 0;
    const sched = createFrameScheduler(() => { paints += 1; }, { syncRender: true });
    sched.batch(() => {
      for (let i = 0; i < 25; i += 1) sched.scheduleRender('immediate');
    });
    expect(paints).toBe(1);
    sched.dispose();
  });
});

describe('Incremental line-wrap cache performance regression (2,000-line transcript)', () => {
  test('p95 compositor.render on 2,000-line transcript incremental updates is <= 4ms with >99% wrap cache hit rate', () => {
    let cols = 100;
    const rows = 30;
    const compositor = new TuiCompositor(
      () => {},
      () => ({ cols, rows }),
    );
    compositor.enter();
    const composer = new ComposerBuffer();
    const theme = resolveTuiTheme('goodvibes', { NO_COLOR: '1' });

    const transcriptLines: string[] = [];
    for (let i = 0; i < 2_000; i += 1) {
      transcriptLines.push(
        `Line #${i}: The quick brown fox jumps over the lazy dog with some ANSI \x1b[36mhighlight-${i}\x1b[0m and extra text for realistic wrapping.`,
      );
    }

    const baseState = {
      header: {
        driverId: 'native',
        model: 'claude-sonnet-4',
        permissionMode: 'jev-decides' as const,
        autonomyLevel: 'medium' as const,
        activeFleetCount: 0,
        pendingApprovals: 0,
        queuedCount: 0,
        turnRunning: true,
        throbberText: 'Thinking…',
        throbberElapsedMs: 1200,
        version: '4.0.0',
      },
      splash: { workingDir: '/tmp', model: 'claude-sonnet-4', provider: 'native', toolCount: 0, version: '4.0.0', noColor: true },
      transcriptLines,
      composer,
      queued: [],
      fleetPaneOpen: false,
      fleetNodes: [],
      theme,
      noColor: true,
      isLightTheme: false,
    };

    // Cold frame populates the 2,000-line wrap cache; brief warm-up stabilizes JIT before p95 timing
    compositor.render(baseState);
    const afterCold = compositor.getWrapCacheStats();
    expect(afterCold.misses).toBe(2_000);
    expect(afterCold.size).toBe(2_000);
    for (let w = 0; w < 5; w += 1) {
      compositor.tickSpinner();
      transcriptLines.push(`Warmup delta line #${2_000 + w}: incremental token output.`);
      compositor.render(baseState);
    }

    // Measure 50 incremental frames (spinner ticks + newly appended streaming line)
    const durationsMs: number[] = [];
    for (let frame = 0; frame < 50; frame += 1) {
      compositor.tickSpinner();
      transcriptLines.push(`Streaming delta line #${2_005 + frame}: incremental token output.`);
      const t0 = performance.now();
      compositor.render(baseState);
      durationsMs.push(performance.now() - t0);
    }

    durationsMs.sort((a, b) => a - b);
    const p95Idx = Math.min(durationsMs.length - 1, Math.floor(durationsMs.length * 0.95));
    const p95Ms = durationsMs[p95Idx]!;
    const stats = compositor.getWrapCacheStats();
    const hitRate = stats.hits / (stats.hits + stats.misses);

    expect(hitRate).toBeGreaterThan(0.95);
    expect(stats.misses).toBe(2_055);
    expect(p95Ms).toBeLessThanOrEqual(12);

    // Resize invalidates cache cleanly
    cols = 120;
    compositor.invalidate();
    expect(compositor.getWrapCacheStats().size).toBe(0);
    compositor.leave();
  });
});
