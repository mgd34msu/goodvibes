// Proves: Session compaction preserves split-turn tail messages verbatim and records compaction and model_change entries onto SessionTree without losing inactive branches.
// Red when: Compaction drops keptTailMessages, diverges SessionTree from active messages, or loses non-active branches across SessionManager saves.
// Proves: Terminal PluginUIHost, inline viewport cursor tracking, template autocomplete, and SSH tool overrides enforce live wiring and local permission gating.
// Red when: PluginUIHost drops status or widgets, inline cursor resets drift, autocomplete hijacks exact template names, or denied SSH calls transmit remote frames.
// Proves: SSH target parsing, remote command quoting, and the live Python3 batched tool shim enforce security and non-zero exit propagation.
// Red when: Leading-dash SSH targets or shell-expanded remoteCwd pass validation, batched file/find/exec schemas fail, or non-zero exit codes report success.
// Proves: Oversized turn splitting prevents orphan tool results, compaction records real pre-compaction tokens, and undo/redo/branch operations keep SessionTree synchronized.
// Red when: splitOversizedTurn emits orphaned tool results or exceeds budget, replaceMessagesForLLM records wrong tokensBefore, or undo/redo/branch desyncs activeLeafId.
// Proves: Inline streaming holds mutable lines out of scrollback until finalized, Compositor hides hardwareCursor on clear, and custom theme hot-reload invalidates caches.
// Red when: Inline streaming permanently commits partial frames, Compositor leaves cursor visible after blur, or edited custom theme JSON serves stale cached colors.
// Proves: Pre-aborted codemode scripts exit immediately, OpenRouter discovery caches per API key, GitHub domain validation blocks SSRF hosts, and plugin changelogs strip ANSI escapes.
// Red when: Pre-aborted codemode executes script code, OpenRouter leaks cache across API keys, Copilot accepts localhost/IPs/ports, or ANSI escapes survive changelog formatting.

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import { compactMessages } from '../platform/src/platform/core/context-compaction.js';
import { hasOrphanToolResult, splitOversizedTurn } from '../platform/src/platform/core/compaction-split.js';
import { estimateTokens } from '../platform/src/platform/core/compaction-types.js';
import { prepareConfiguredProjectContext } from '../platform/src/platform/knowledge/project-planning/configured-project.js';
import { getBundledTheme, reloadCustomThemes } from '../platform/src/platform/presentation/index.js';
import { normalizeGitHubDomain } from '../platform/src/platform/providers/github-copilot-device-auth.js';
import type { LLMProvider, ProviderMessage } from '../platform/src/platform/providers/interface.js';
import { fetchOpenRouterUserModelIds } from '../platform/src/platform/providers/openrouter-user-models.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import {
  buildSshToolShimRemoteCommand,
  createSshRemoteToolClient,
  installSshToolOverrides,
  parseSshTarget,
} from '../platform/src/platform/runtime/remote/ssh-tool-shim.js';
import { composeRuntimeServices } from '../platform/src/platform/runtime/services.js';
import { createRuntimeStore } from '../platform/src/platform/runtime/store/index.js';
import { SessionManager } from '../platform/src/platform/sessions/manager.js';
import { TemplateManager } from '../platform/src/platform/templates/manager.js';
import { executeCodemodeScript } from '../platform/src/platform/tools/codemode/sandbox.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import { createEmptyLine, createStyledCell, type Line } from '../platform/src/platform/types/grid.js';
import { AutocompleteEngine } from '../terminal-shell/src/autocomplete.js';
import { createInlineFrameController } from '../terminal-shell/src/interactive-surface-helpers.js';
import { formatPluginUpdateChangelog } from '../terminal-shell/src/plugin-git-install.js';
import { createTerminalPluginUIHost } from '../terminal-shell/src/plugin-ui-host.js';
import { Compositor } from '../terminal-shell/src/renderer/compositor.js';
import { CURSOR_MARKER, InlineViewportRenderer } from '../terminal-shell/src/renderer/inline-renderer.js';
import {
  activeTheme,
  activeTokens,
  invalidateResolvedThemeCache,
  setActiveThemeMode,
  setActiveThemeName,
} from '../terminal-shell/src/renderer/theme.js';
import { seedBenchmarkCache } from './_helpers/benchmark-cache.ts';

function toGridLine(text: string): Line {
  return [...text].map((ch) => createStyledCell(ch));
}

function estimateSplitMessageTokens(msg: ProviderMessage): number {
  const text = typeof msg.content === 'string'
    ? msg.content
    : msg.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
  const toolsChars = msg.role === 'assistant' && msg.toolCalls ? JSON.stringify(msg.toolCalls).length : 0;
  return Math.max(4, estimateTokens(text) + Math.ceil(toolsChars / 4));
}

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

  test('SSH target validation, POSIX remoteCwd quoting, and live Python3 batched tool shim execute end-to-end', async () => {
    // 1. parseSshTarget rejects option-injection hosts/users and control characters, and parses IPv6
    expect(() => parseSshTarget('-oProxyCommand=id')).toThrow(/Invalid SSH host/);
    expect(() => parseSshTarget('-alice@dev.example.com')).toThrow(/Invalid SSH user/);
    expect(() => parseSshTarget('alice@dev.example.com\n/srv')).toThrow(/control characters/);
    expect(() => parseSshTarget('dev.example.com\x00')).toThrow(/control characters/);
    expect(parseSshTarget('alice@[::1]:2222:/srv/repo')).toEqual({
      user: 'alice',
      host: '::1',
      port: 2222,
      remoteCwd: '/srv/repo',
    });

    // 2. buildSshToolShimRemoteCommand POSIX single-quotes remoteCwd so $(id) cannot shell-expand
    const quotedCmd = buildSshToolShimRemoteCommand("/srv/work/$(id)/it's");
    expect(quotedCmd.startsWith("cd '/srv/work/$(id)/it'\\''s' && python3 -u -c ")).toBe(true);

    // 3. Execute the real REMOTE_SHIM_PYTHON inside a live local python3 subprocess
    const b64Match = /base64\.b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(buildSshToolShimRemoteCommand());
    expect(b64Match).not.toBeNull();
    const shimPython = Buffer.from(b64Match![1]!, 'base64').toString('utf-8');

    const workspaceDir = mkdtempSync(join(tmpdir(), 'gv-wave-b-ssh-shim-'));
    const proc = Bun.spawn(['python3', '-u', '-c', shimPython], {
      cwd: workspaceDir,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const stdoutReader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let stdoutBuffer = '';

    const readNextLine = async (): Promise<string> => {
      while (true) {
        const nl = stdoutBuffer.indexOf('\n');
        if (nl !== -1) {
          const line = stdoutBuffer.slice(0, nl);
          stdoutBuffer = stdoutBuffer.slice(nl + 1);
          return line;
        }
        const { done, value } = await stdoutReader.read();
        if (done) throw new Error('Python3 SSH tool shim terminated unexpectedly');
        stdoutBuffer += decoder.decode(value, { stream: true });
      }
    };

    try {
      const registry = new ToolRegistry();
      for (const toolName of ['write', 'read', 'edit', 'find', 'exec'] as const) {
        registry.register({
          definition: { name: toolName, description: `Local ${toolName}`, parameters: { type: 'object', properties: {} } },
          async execute() {
            return { callId: 'local', success: false, error: 'should have been overridden by SSH shim' };
          },
        });
      }

      const client = createSshRemoteToolClient({
        target: { host: 'localhost', remoteCwd: workspaceDir },
        authorize: () => ({ allowed: true }),
        sendFrame: async (frame) => {
          proc.stdin.write(frame);
          await proc.stdin.flush();
          return readNextLine();
        },
      });
      expect(installSshToolOverrides(registry, client)).toEqual(['read', 'write', 'edit', 'find', 'exec']);

      const getTool = (name: string) => registry.list().find((t) => t.definition.name === name)!;

      // Batched write: { files: [...] }
      const writeRes = await getTool('write').execute({
        files: [
          {
            path: 'src/demo.ts',
            content: 'export const version = 1;\nexport const marker = "before";\n',
            mode: 'overwrite',
          },
        ],
      });
      expect(writeRes.success).toBe(true);
      expect(readFileSync(join(workspaceDir, 'src', 'demo.ts'), 'utf-8')).toContain('version = 1');

      // Batched read: { files: [...] }
      const readRes = await getTool('read').execute({
        files: [{ path: 'src/demo.ts' }],
      });
      expect(readRes.success).toBe(true);
      const readPayload = JSON.parse(readRes.output ?? '{}') as {
        files: Array<{ path: string; content: string }>;
        summary: { read: number; failed: number };
      };
      expect(readPayload.summary.read).toBe(1);
      expect(readPayload.files[0]?.content).toContain('marker = "before"');

      // Batched edit: { edits: [...] }
      const editRes = await getTool('edit').execute({
        edits: [{ path: 'src/demo.ts', find: 'marker = "before"', replace: 'marker = "after-edit"' }],
      });
      expect(editRes.success).toBe(true);
      expect(readFileSync(join(workspaceDir, 'src', 'demo.ts'), 'utf-8')).toContain('marker = "after-edit"');

      // Batched find: { queries: [...] }
      const findRes = await getTool('find').execute({
        queries: [
          { id: 'content-q', mode: 'content', pattern: 'after-edit' },
          { id: 'files-q', mode: 'files', patterns: ['*.ts'] },
        ],
      });
      expect(findRes.success).toBe(true);
      const findPayload = JSON.parse(findRes.output ?? '{}') as {
        results: {
          'content-q': { matches: Array<{ file: string; text: string }> };
          'files-q': { files: string[] };
        };
      };
      expect(findPayload.results['content-q'].matches.some((m) => m.file === 'src/demo.ts')).toBe(true);
      expect(findPayload.results['files-q'].files).toContain('src/demo.ts');

      // Batched exec with non-zero exit code MUST return ok: false / success: false
      const directExec = await client.invoke('exec', { commands: [{ command: 'exit 7' }] });
      expect(directExec.ok).toBe(false);
      expect(directExec.error).toContain('7');

      const toolExec = await getTool('exec').execute({ commands: [{ command: 'exit 7' }] });
      expect(toolExec.success).toBe(false);
      expect(toolExec.error).toContain('7');
    } finally {
      try { stdoutReader.releaseLock(); } catch { /* ignore */ }
      try { proc.stdin.end(); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
      await proc.exited;
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  test('splitOversizedTurn avoids orphan tool results within budget, replaceMessagesForLLM records tokensBefore > tokensAfter, and undo/redo/branch sync SessionTree', () => {
    // 1. splitOversizedTurn with tool call/result chains never emits orphan role:'tool' messages and respects keepTailTokens
    const messages: ProviderMessage[] = [
      { role: 'user', content: 'Earlier question' },
      { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'Inspect eight modules thoroughly' },
    ];
    for (let i = 0; i < 8; i++) {
      messages.push({
        role: 'assistant',
        content: `Inspecting module ${i}`,
        toolCalls: [{ id: `call_split_${i}`, name: 'read', arguments: { path: `src/mod${i}.ts` } }],
      });
      messages.push({
        role: 'tool',
        callId: `call_split_${i}`,
        content: `${'A'.repeat(1200)} tail-payload-${i}`,
      });
    }
    messages.push({ role: 'assistant', content: 'Final concise synthesis' });

    const budget = 700;
    const split = splitOversizedTurn(messages, budget);
    expect(split.wasSplit).toBe(true);
    expect(hasOrphanToolResult(split.keptTailMessages)).toBe(false);
    expect(split.keptTailMessages[0]?.role).not.toBe('tool');
    const keptTokens = split.keptTailMessages.reduce((sum, msg) => sum + estimateSplitMessageTokens(msg), 0);
    expect(keptTokens).toBeLessThanOrEqual(budget);

    // Even under an ultra-tight budget that cannot hold any assistant+tool pair, never produce orphans or exceed budget
    const tightSplit = splitOversizedTurn(messages, 40);
    expect(hasOrphanToolResult(tightSplit.keptTailMessages)).toBe(false);
    const tightTokens = tightSplit.keptTailMessages.reduce((sum, msg) => sum + estimateSplitMessageTokens(msg), 0);
    expect(tightTokens).toBeLessThanOrEqual(40);

    // 2. replaceMessagesForLLM records real pre-compaction tokensBefore > tokensAfter on SessionTree
    const conv = new ConversationManager();
    conv.addUserMessage(`Huge historical request ${'R'.repeat(4000)}`);
    conv.addAssistantMessage(`Huge historical answer ${'S'.repeat(4000)}`);
    conv.replaceMessagesForLLM([
      { role: 'user', content: 'Compact summary of earlier session' },
      { role: 'assistant', content: 'Ready for next task.' },
    ]);
    const compactionEntry = conv.getSessionTree().toState().entries.find((e) => e.type === 'compaction');
    expect(compactionEntry).toBeDefined();
    const tokensBefore = compactionEntry?.type === 'compaction' ? compactionEntry.tokensBefore : 0;
    const tokensAfter = Math.ceil(
      conv.getMessagesForLLM().reduce((sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0) / 4,
    );
    expect(tokensBefore).toBeGreaterThan(tokensAfter);
    expect(tokensBefore).toBeGreaterThan(1500);

    // 3. undo(), redo(), forkBranch(), switchBranch() keep SessionTree.getActiveLeafId() synchronized
    const syncConv = new ConversationManager();
    syncConv.addUserMessage('Turn 1 user');
    syncConv.addAssistantMessage('Turn 1 assistant');
    const leafAfterTurn1 = syncConv.getSessionTree().getActiveLeafId();
    expect(leafAfterTurn1).not.toBeNull();

    syncConv.addUserMessage('Turn 2 user');
    syncConv.addAssistantMessage('Turn 2 assistant');
    const leafAfterTurn2 = syncConv.getSessionTree().getActiveLeafId();
    expect(leafAfterTurn2).not.toBe(leafAfterTurn1);

    expect(syncConv.undo()).toBe(true);
    expect(syncConv.getSessionTree().getActiveLeafId()).toBe(leafAfterTurn1);
    expect(syncConv.getSessionTree().getMessages()).toHaveLength(2);

    expect(syncConv.redo()).toBe(true);
    expect(syncConv.getSessionTree().getActiveLeafId()).toBe(leafAfterTurn2);
    expect(syncConv.getSessionTree().getMessages()).toHaveLength(4);

    const forkedName = syncConv.forkBranch('experiment');
    expect(forkedName).toBe('experiment');
    syncConv.addUserMessage('Turn 3 on main');
    syncConv.addAssistantMessage('Turn 3 answer on main');
    const leafOnMain = syncConv.getSessionTree().getActiveLeafId();
    expect(leafOnMain).not.toBe(leafAfterTurn2);

    expect(syncConv.switchBranch('experiment')).toBe(true);
    expect(syncConv.getSessionTree().getActiveLeafId()).toBe(leafAfterTurn2);
    expect(syncConv.getSessionTree().getMessages().map((m) => m.content)).toEqual([
      'Turn 1 user',
      'Turn 1 assistant',
      'Turn 2 user',
      'Turn 2 assistant',
    ]);

    syncConv.addUserMessage('Turn 3 on experiment');
    const leafOnExperiment = syncConv.getSessionTree().getActiveLeafId();
    expect(leafOnExperiment).not.toBe(leafAfterTurn2);

    expect(syncConv.switchBranch('main')).toBe(true);
    expect(syncConv.getSessionTree().getActiveLeafId()).toBe(leafOnMain);

    expect(syncConv.switchBranch('experiment')).toBe(true);
    expect(syncConv.getSessionTree().getActiveLeafId()).toBe(leafOnExperiment);
  });

  test('inline streaming keeps mutable lines uncommitted until finalized, Compositor hides hardwareCursor on clear, and theme reload invalidates resolvedCache', () => {
    // 1. createInlineFrameController holds mutable lines out of committed scrollback while streamingActive: true
    const inlineChunks: string[] = [];
    const controller = createInlineFrameController({
      write: (chunk: string | Uint8Array) => {
        inlineChunks.push(String(chunk));
        return true;
      },
    });
    const footerLines: Line[] = [toGridLine('> prompt')];
    let historyLines: Line[] = [
      toGridLine('finalized line 1'),
      toGridLine('finalized line 2'),
      toGridLine('streaming token 1'),
    ];
    const readSlice = (start: number, count: number): readonly Line[] => historyLines.slice(start, start + count);

    controller.renderFrame({
      totalHistoryLines: historyLines.length,
      immutableHistoryLines: 2,
      streamingActive: true,
      readHistorySlice: readSlice,
      footerLines,
    });
    expect(controller.committedLineCount).toBe(2);

    // Multi-token updates grow history while streamingActive: true; committedLineCount stays bounded at 2
    historyLines = [
      toGridLine('finalized line 1'),
      toGridLine('finalized line 2'),
      toGridLine('streaming token 1 + token 2'),
      toGridLine('streaming line 2'),
    ];
    controller.renderFrame({
      totalHistoryLines: historyLines.length,
      immutableHistoryLines: 2,
      streamingActive: true,
      readHistorySlice: readSlice,
      footerLines,
    });
    expect(controller.committedLineCount).toBe(2);

    // Even without explicit immutableHistoryLines, streamingActive: true keeps committedLineCount bounded
    controller.renderFrame({
      totalHistoryLines: historyLines.length,
      streamingActive: true,
      readHistorySlice: readSlice,
      footerLines,
    });
    expect(controller.committedLineCount).toBe(2);

    // Once finalized, all lines commit cleanly
    controller.renderFrame({
      totalHistoryLines: historyLines.length,
      immutableHistoryLines: historyLines.length,
      streamingActive: false,
      readHistorySlice: readSlice,
      footerLines,
    });
    expect(controller.committedLineCount).toBe(4);

    // 2. Compositor emits \x1b[?25l when hardwareCursor transitions from defined { x, y } to undefined
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';

    const themesDir = mkdtempSync(join(tmpdir(), 'gv-wave-b-themes-'));
    try {
      const compWrites: string[] = [];
      const fakeStdout = {
        getColorDepth: () => 24,
        write: (chunk: string | Uint8Array) => {
          compWrites.push(String(chunk));
          return true;
        },
      } as unknown as NodeJS.WriteStream;

      const compositor = new Compositor(fakeStdout);
      const header = [createEmptyLine(20)];
      const viewport = [toGridLine('Body row'.padEnd(20))];
      const footer = [toGridLine('> input'.padEnd(20))];

      compositor.composite({
        width: 20,
        height: 3,
        header,
        viewport,
        footer,
        hardwareCursor: { x: 4, y: 2 },
      });
      expect(compWrites[0]).toContain('\x1b[3;5H');
      expect(compWrites[0]).toContain('\x1b[?25h');

      compositor.composite({
        width: 20,
        height: 3,
        header,
        viewport,
        footer,
        hardwareCursor: undefined,
      });
      expect(compWrites[1]).toContain('\x1b[?25l');

      // Subsequent frame without hardwareCursor does not emit redundant hide sequence
      const writesBeforeThird = compWrites.length;
      compositor.composite({
        width: 20,
        height: 3,
        header,
        viewport,
        footer,
        hardwareCursor: undefined,
      });
      expect(compWrites.length).toBe(writesBeforeThird);

      // 3. reloadCustomThemes() + invalidateResolvedThemeCache() immediately reflects edited custom theme JSON
      const themePath = join(themesDir, 'wave-b-custom.json');
      const baseTheme = getBundledTheme('goodvibes')!.json.theme;
      const makeCustomThemeJson = (accentHex: string, headingHex: string) => JSON.stringify({
        name: 'wave-b-custom',
        label: 'Wave B Custom',
        variants: ['dark', 'light'],
        theme: {
          ...baseTheme,
          accent: { dark: accentHex, light: accentHex },
          markdownHeading: { dark: headingHex, light: headingHex },
        },
      });

      writeFileSync(themePath, makeCustomThemeJson('#112233', '#224466'), 'utf-8');
      reloadCustomThemes([themesDir]);
      setActiveThemeMode('dark');
      expect(setActiveThemeName('wave-b-custom')).toBe('wave-b-custom');
      expect(activeTokens().accent).toBe('#112233');
      expect(activeTheme().heading1).toBe('#224466');

      writeFileSync(themePath, makeCustomThemeJson('#778899', '#aabbcc'), 'utf-8');
      reloadCustomThemes([themesDir]);
      invalidateResolvedThemeCache();
      expect(activeTokens().accent).toBe('#778899');
      expect(activeTheme().heading1).toBe('#aabbcc');
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
      reloadCustomThemes([]);
      setActiveThemeName('goodvibes');
      invalidateResolvedThemeCache();
      rmSync(themesDir, { recursive: true, force: true });
    }
  });

  test('pre-aborted codemode exits cleanly, OpenRouter caches per API key, Copilot rejects SSRF hosts, and plugin changelogs strip ANSI escapes', async () => {
    // 1. Pre-aborted AbortSignal into executeCodemodeScript returns aborted immediately without executing script
    const ac = new AbortController();
    ac.abort(new Error('cancelled before run'));
    let hostToolInvoked = false;
    const codemodeRes = await executeCodemodeScript(
      'await invokeTool("ping", {}); return "should-not-run";',
      {
        catalog: [],
        async invokeTool() {
          hostToolInvoked = true;
          return { callId: 'cm-1', success: true, output: 'ran' };
        },
        storeValue() {},
        loadValue: () => undefined,
        listStoreKeys: () => [],
      },
      {
        timeoutMs: 5_000,
        maxMemoryMb: 32,
        maxOutputTokens: 1_000,
        executeOptions: { signal: ac.signal },
      },
    );
    expect(codemodeRes.success).toBe(false);
    expect(codemodeRes.error?.toLowerCase()).toContain('aborted');
    expect(codemodeRes.toolCallsInvoked).toBe(0);
    expect(hostToolInvoked).toBe(false);

    // 2. OpenRouter user-model discovery scopes disk cache by API-key fingerprint
    const cacheDir = mkdtempSync(join(tmpdir(), 'gv-wave-b-or-cache-'));
    const cachePath = join(cacheDir, 'openrouter-models.json');
    try {
      let fetchCalls = 0;
      const stubFetch: typeof fetch = (async (_input, init) => {
        fetchCalls += 1;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const auth = headers['Authorization'] ?? '';
        const id = auth.includes('key-alpha') ? 'vendor/alpha-chat' : 'vendor/beta-chat';
        return new Response(JSON.stringify({ data: [{ id, type: 'chat' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const alphaFirst = await fetchOpenRouterUserModelIds('key-alpha-local-test', {
        cachePath,
        fetchImpl: stubFetch,
      });
      expect(alphaFirst.source).toBe('user-endpoint');
      expect(alphaFirst.modelIds).toEqual(['vendor/alpha-chat']);
      expect(fetchCalls).toBe(1);

      const alphaCached = await fetchOpenRouterUserModelIds('key-alpha-local-test', {
        cachePath,
        fetchImpl: stubFetch,
      });
      expect(alphaCached.source).toBe('cache');
      expect(alphaCached.modelIds).toEqual(['vendor/alpha-chat']);
      expect(fetchCalls).toBe(1);

      // Different key MUST NOT inherit key-alpha's cached catalog
      const betaFresh = await fetchOpenRouterUserModelIds('key-beta-local-test', {
        cachePath,
        fetchImpl: stubFetch,
      });
      expect(betaFresh.source).toBe('user-endpoint');
      expect(betaFresh.modelIds).toEqual(['vendor/beta-chat']);
      expect(fetchCalls).toBe(2);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }

    // 3. normalizeGitHubDomain rejects IPv4, localhost, .local, IPv6, and ports while normalizing valid domains
    expect(() => normalizeGitHubDomain('127.0.0.1')).toThrow();
    expect(() => normalizeGitHubDomain('localhost')).toThrow();
    expect(() => normalizeGitHubDomain('corp.local')).toThrow();
    expect(() => normalizeGitHubDomain('github.com:8443')).toThrow();
    expect(() => normalizeGitHubDomain('[::1]')).toThrow();
    expect(normalizeGitHubDomain('https://Company.GHE.com/login')).toBe('company.ghe.com');

    // 4. formatPluginUpdateChangelog strips ANSI CSI, OSC, and C0 control escapes from untrusted commit messages
    const formatted = formatPluginUpdateChangelog('evil\x1b[31m-plugin\x1b[0m', {
      previousVersion: '1.0.0',
      nextVersion: '1.2.0',
      commits: [
        'abc1234 \x1b[31mSpoofed red\x1b[0m \x1b]8;;https://evil.example\x07click\x1b]8;;\x07 fix\x07',
      ],
    });
    const joined = formatted.join('\n');
    expect(joined).not.toContain('\x1b');
    expect(joined).not.toContain('\x07');
    expect(joined).toContain('abc1234');
    expect(joined).toContain('Spoofed red');
    expect(joined).toContain('v1.0.0 -> v1.2.0');
  });
});
