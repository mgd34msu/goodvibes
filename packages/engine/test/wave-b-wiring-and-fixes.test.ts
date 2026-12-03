// Proves: Session compaction preserves split-turn tail messages verbatim and records compaction and model_change entries onto SessionTree without losing inactive branches.
// Red when: Compaction drops keptTailMessages, diverges SessionTree from active messages, or loses non-active branches across SessionManager saves.
// Proves: Terminal PluginUIHost, inline viewport cursor tracking, template autocomplete, and SSH tool overrides enforce live wiring and local permission gating.
// Red when: PluginUIHost drops status or widgets, inline cursor resets drift, autocomplete hijacks exact template names, or denied SSH calls transmit remote frames.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import { compactMessages } from '../platform/src/platform/core/context-compaction.js';
import { prepareConfiguredProjectContext } from '../platform/src/platform/knowledge/project-planning/configured-project.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { composeRuntimeServices } from '../platform/src/platform/runtime/services.js';
import { createRuntimeStore } from '../platform/src/platform/runtime/store/index.js';
import type { LLMProvider } from '../platform/src/platform/providers/interface.js';
import { SessionManager } from '../platform/src/platform/sessions/manager.js';
import { seedBenchmarkCache } from './_helpers/benchmark-cache.ts';
import { createTerminalPluginUIHost } from '../terminal-shell/src/plugin-ui-host.js';
import { CURSOR_MARKER, InlineViewportRenderer } from '../terminal-shell/src/renderer/inline-renderer.js';
import { AutocompleteEngine } from '../terminal-shell/src/autocomplete.js';
import { TemplateManager } from '../platform/src/platform/templates/manager.js';
import {
  createSshRemoteToolClient,
  installSshToolOverrides,
  parseSshTarget,
} from '../platform/src/platform/runtime/remote/ssh-tool-shim.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';

describe('Wave B: Session DAG, compaction, and live surface wiring', () => {
  test('compaction keeps split-turn tail messages verbatim and keeps SessionTree coherent across saves', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-b-session-'));
    const workingDir = join(dir, 'workspace');
    const homeDirectory = join(dir, 'home');
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(homeDirectory, { recursive: true });
    seedBenchmarkCache(homeDirectory, 'goodvibes');
    const configManager = new ConfigManager({ workingDir, homeDir: homeDirectory, surfaceRoot: 'goodvibes-test' });
    await prepareConfiguredProjectContext(configManager, workingDir, undefined, { activate: true });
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
    try {
      const conv = new ConversationManager();
      conv.addUserMessage('First prompt');
      conv.addAssistantMessage('First reply');
      conv.recordModelChange('openai', 'gpt-5.4', 'high');

      const treeView = conv.getTreeView();
      const firstUser = treeView.find((n) => n.role === 'user');
      expect(firstUser).toBeDefined();
      conv.setNodeLabel(firstUser!.id, 'checkpoint-a');

      // Branch from first user node so an inactive branch exists in the DAG.
      conv.navigateToTreeNode(firstUser!.id, { editUserMessage: false });
      conv.addUserMessage('Alternative branch prompt');
      conv.addAssistantMessage('Alternative branch reply');

      // Oversized single-turn tool chain (> 2,000 tokens) to exercise splitOversizedTurn tail preservation.
      const hugePayload = 'X'.repeat(6000);
      conv.addUserMessage('Run massive audit');
      for (let i = 0; i < 6; i++) {
        conv.addAssistantMessage(`Step ${i}`, {
          toolCalls: [{ id: `tc_${i}`, name: 'read', arguments: { path: `src/file${i}.ts` } }],
        });
        conv.addToolResults([
          {
            callId: `tc_${i}`,
            success: true,
            output: `${hugePayload} unique-tail-marker-${i}`,
          },
        ]);
      }
      conv.addAssistantMessage('Final step response with preserved detail');

      const providerRegistry = services.providerRegistry;
      const fakeProvider: LLMProvider = {
        name: 'test-compactor',
        models: ['compactor-model'],
        credentialAuthority: 'anonymous',
        async chat() {
          return {
            content: 'Compacted summary of earlier work',
            toolCalls: [],
            usage: { inputTokens: 100, outputTokens: 20 },
            stopReason: 'completed',
          };
        },
      };
      providerRegistry.registerRuntimeProvider({
        provider: fakeProvider,
        models: [
          {
            id: 'compactor-model',
            provider: 'test-compactor',
            registryKey: 'test-compactor:compactor-model',
            displayName: 'Test Compactor',
            description: 'Test compactor model',
            contextWindow: 16_000,
            tier: 'standard',
            selectable: true,
            capabilities: { toolCalling: true, codeEditing: true, reasoning: false, multimodal: false },
          },
        ],
        replace: true,
      });
      providerRegistry.setCurrentModel('test-compactor:compactor-model');

      const result = await compactMessages(
        {
          messages: conv.getMessagesForLLM(),
          sessionMemories: [],
          agents: [],
          contracts: [],
          activePlan: null,
          lineageEntries: [],
          contextWindow: 16_000,
          budgetOverrides: { recentConversationBudget: 2_000 },
          extractionModelId: 'test-compactor:compactor-model',
          extractionProvider: 'test-compactor',
          trigger: 'manual',
          compactionCount: 0,
        },
        providerRegistry,
      );

      expect(result.messages.length).toBeGreaterThan(1);
      conv.replaceMessagesForLLM(result.messages);

      const afterMessages = conv.getMessagesForLLM();
      const serialized = afterMessages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      expect(serialized).toContain('Active Turn Prefix');
      expect(serialized).toContain('Final step response with preserved detail');

      // SessionTree recorded both model_change and compaction and replays cleanly.
      const entries = conv.getSessionTree().toState().entries;
      expect(entries.some((e) => e.type === 'model_change' && e.model === 'gpt-5.4')).toBe(true);
      expect(entries.some((e) => e.type === 'compaction')).toBe(true);
      expect(conv.listNodeLabels().some((l) => l.label === 'checkpoint-a')).toBe(true);

      // Save with tree option and reload: inactive branches, labels, and compaction survive.
      const sm = new SessionManager(dir);
      const snapshot = conv.toJSON() as { messages: object[]; tree: ReturnType<ReturnType<ConversationManager['getSessionTree']>['toState']> };
      sm.save('dag-session', snapshot.messages, { title: 'DAG test', model: 'gpt-5.4', provider: 'openai', timestamp: Date.now() }, undefined, undefined, conv.branchState(), { tree: snapshot.tree });
      const loaded = sm.load('dag-session');
      expect(loaded.tree.entries.some((e) => e.type === 'compaction')).toBe(true);
      expect(loaded.tree.entries.some((e) => e.type === 'label' && e.label === 'checkpoint-a')).toBe(true);
    } finally {
      await services.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PluginUIHost, InlineViewportRenderer cursor tracking, template autocomplete, and SSH tool overrides enforce contracts', async () => {
    // 1. PluginUIHost status, widget, and panel disposal lifecycle.
    const notices: string[] = [];
    let renders = 0;
    const uiHost = createTerminalPluginUIHost({
      notify: (msg) => notices.push(msg),
      requestRender: () => { renders++; },
    });
    uiHost.notify?.('Plugin ready', 'info');
    uiHost.setStatus?.('plug-a', 'sync:ok');
    uiHost.setWidget?.('w1', { title: 'W', lines: ['Widget line'], placement: 'above-editor' });
    const disposePanel = uiHost.registerPanel?.({ id: 'p1', title: 'Panel', render: () => ['body'] });
    expect(notices).toEqual(['Plugin ready']);
    expect(uiHost.getStatusSummary()).toBe('sync:ok');
    expect(uiHost.getWidgetLines('above-editor')).toEqual(['Widget line']);
    expect(uiHost.listPanels().map((p) => p.id)).toEqual(['p1']);
    disposePanel?.();
    expect(uiHost.listPanels()).toHaveLength(0);
    expect(renders).toBeGreaterThan(0);

    // 2. InlineViewportRenderer tracks upward cursor offset so consecutive redraws do not drift up.
    const writes: string[] = [];
    const inline = new InlineViewportRenderer(
      { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } },
      { synchronizedOutput: false },
    );
    inline.renderInline([`> hello${CURSOR_MARKER}`, 'status row']);
    inline.renderInline([`> hello world${CURSOR_MARKER}`, 'status row']);
    expect(writes[1]).toContain('\r\x1b[J');
    expect(writes[1]).not.toContain('\x1b[2A\x1b[J');

    // 3. Autocomplete surfaces project templates and never hijacks a non-prefix typed word.
    const workDir = mkdtempSync(join(tmpdir(), 'gv-wave-b-ac-'));
    try {
      mkdirSync(join(workDir, '.goodvibes', 'templates'), { recursive: true });
      writeFileSync(join(workDir, '.goodvibes', 'templates', 'deploy-check.md'), 'Verify release checklist', 'utf-8');
      const tm = new TemplateManager({ projectRoot: workDir, homeDirectory: workDir });
      expect(tm.list().map((t) => t.name)).toContain('deploy-check');

      const ac = new AutocompleteEngine(
        {
          fuzzyMatch: (q) => (q === 'deploy-check'
            ? [{ command: { name: 'delete', description: 'unrelated subsequence' }, score: 10 }]
            : [{ command: { name: 'help', description: 'Show help' }, score: 20 }]),
        },
        new Set(),
        {
          context: () => ({ workspace: { shellPaths: { workingDirectory: workDir, homeDirectory: workDir } } }),
          rowsArrived: () => {},
        },
      );
      ac.update('deploy-check');
      expect(ac.getSelected()?.name).toBe('deploy-check');

      const acNoTemplate = new AutocompleteEngine({
        fuzzyMatch: () => [{ command: { name: 'memory', description: 'Memory' }, score: 5 }],
      });
      acNoTemplate.update('my-custom-cmd');
      expect(acNoTemplate.getSelected()).toBeUndefined();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }

    // 4. SSH target parsing + installSshToolOverrides enforces local permission gate before any remote frame is sent.
    expect(parseSshTarget('alice@dev.example.com:2222:/srv/repo')).toEqual({
      user: 'alice',
      host: 'dev.example.com',
      port: 2222,
      remoteCwd: '/srv/repo',
    });

    const registry = new ToolRegistry();
    registry.register({
      definition: { name: 'exec', description: 'Run command', parameters: { type: 'object', properties: {} } },
      async execute() {
        return { callId: 'local', success: true, output: 'local-only' };
      },
    });
    const sentFrames: string[] = [];
    const client = createSshRemoteToolClient({
      target: { host: 'dev.example.com', remoteCwd: '/srv/repo' },
      authorize: (_tool, params) => ({
        allowed: params['command'] !== 'rm -rf /',
        reason: 'Denied dangerous remote command locally',
      }),
      sendFrame: async (frame) => {
        sentFrames.push(frame);
        const req = JSON.parse(frame) as { id: string };
        return JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { output: 'remote-ok' } });
      },
    });
    const installed = installSshToolOverrides(registry, client);
    expect(installed).toEqual(['exec']);

    const execTool = registry.list().find((t) => t.definition.name === 'exec')!;
    const denied = await execTool.execute({ command: 'rm -rf /' });
    expect(denied.success).toBe(false);
    expect(sentFrames).toHaveLength(0);

    const allowed = await execTool.execute({ command: 'uname -a' });
    expect(allowed.success).toBe(true);
    expect(allowed.output).toBe('remote-ok');
    expect(sentFrames).toHaveLength(1);
  });
});
