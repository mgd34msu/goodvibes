// Proves: Session compaction preserves split-turn tail messages verbatim, multi-branch crash recovery preserves inactive branches and labels, and SessionTree keeps activeLeafId null and batched branch file summaries coherent.
// Red when: Compaction drops keptTailMessages, crash recovery loses inactive branches or labels, SessionTree drops explicit activeLeafId null or batched files/edits paths, or SessionManager saves lose branches.
// Proves: Terminal PluginUIHost, inline viewport cursor tracking, template autocomplete, and SSH tool overrides enforce live wiring and local permission gating.
// Red when: PluginUIHost drops status or widgets, inline cursor resets drift, autocomplete hijacks exact template names, or denied SSH calls transmit remote frames.
// Proves: SSH target parsing, remote command quoting, and the live Python3 batched tool shim enforce security, ranged/empty reads, path-normalized/replace_all/UTF-8 edits, single-file/recursive globs, and non-zero exit propagation.
// Red when: Leading-dash SSH targets, @ in remoteCwd, or shell-expanded remoteCwd misparse; >2 MiB ranged or empty reads fail; ./a.ts vs a.ts edits, replace_all, or non-UTF-8 refusal break; find misses single files or ** globs; or non-zero exits report success.
// Proves: Oversized turn splitting prevents orphan tool results, compaction records real pre-compaction tokens, and undo/redo/branch operations keep SessionTree synchronized.
// Red when: splitOversizedTurn emits orphaned tool results or exceeds budget, replaceMessagesForLLM records wrong tokensBefore, or undo/redo/branch desyncs activeLeafId.
// Proves: Inline streaming renders mutable tail lines out of scrollback without duplicating committed scrollback on narrow-wrap resize or leaving output after reset, Compositor hides hardwareCursor on clear, and custom theme hot-reload auto-invalidates caches.
// Red when: Inline streaming omits mutable lines, duplicates scrollback on resize, or fails to clear on reset; Compositor leaves cursor visible after blur; or edited custom theme JSON serves stale colors before manual cache invalidation.
// Proves: Pre-aborted codemode scripts exit immediately, OpenRouter discovery caches per API key, GitHub domain validation blocks SSRF hosts, parseGitPluginSpec preserves URL userinfo, and plugin changelogs strip ANSI escapes.
// Red when: Pre-aborted codemode executes script code, OpenRouter leaks cache across API keys, Copilot accepts localhost/IPs/ports, parseGitPluginSpec splits on userinfo @, or ANSI escapes survive changelog formatting.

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
  applyRecoverySnapshot,
  confirmRecoveryRestore,
} from '../platform/src/platform/runtime/recovery-snapshot-apply.js';
import {
  buildSshToolShimRemoteCommand,
  createSshRemoteToolClient,
  installSshToolOverrides,
  parseSshTarget,
} from '../platform/src/platform/runtime/remote/ssh-tool-shim.js';
import { composeRuntimeServices } from '../platform/src/platform/runtime/services.js';
import {
  loadRecoveryConversation,
  writeRecoveryFile,
} from '../platform/src/platform/runtime/session-recovery.js';
import { createSessionSurface } from '../platform/src/platform/runtime/session-surface.js';
import { createRuntimeStore } from '../platform/src/platform/runtime/store/index.js';
import { SessionManager } from '../platform/src/platform/sessions/manager.js';
import { SessionTree, collectBranchFiles } from '../platform/src/platform/sessions/session-tree.js';
import { TemplateManager } from '../platform/src/platform/templates/manager.js';
import { executeCodemodeScript } from '../platform/src/platform/tools/codemode/sandbox.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import { createEmptyLine, createStyledCell, type Line } from '../platform/src/platform/types/grid.js';
import { AutocompleteEngine } from '../terminal-shell/src/autocomplete.js';
import { createInlineFrameController } from '../terminal-shell/src/interactive-surface-helpers.js';
import { formatPluginUpdateChangelog, parseGitPluginSpec } from '../terminal-shell/src/plugin-git-install.js';
import { createTerminalPluginUIHost } from '../terminal-shell/src/plugin-ui-host.js';
import { Compositor } from '../terminal-shell/src/renderer/compositor.js';
import { DiffEngine } from '../terminal-shell/src/renderer/diff.js';
import { TerminalBuffer } from '../terminal-shell/src/renderer/buffer.js';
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

      // Multi-branch crash recovery (publishRecoverySnapshot -> parseRecoveryFile -> applyRecoverySnapshot)
      // preserves inactive /tree branches and labels
      const recoverySurface = createSessionSurface({
        surfaceRoot: 'goodvibes',
        workingDirectory: workingDir,
        homeDirectory,
      });
      const multiBranchConv = new ConversationManager();
      multiBranchConv.addUserMessage('Shared root prompt');
      multiBranchConv.addAssistantMessage('Shared root answer');
      const rootAssistant = multiBranchConv.getTreeView().find((n) => n.role === 'assistant')!;
      multiBranchConv.setNodeLabel(rootAssistant.id, 'root-checkpoint');

      multiBranchConv.addUserMessage('Inactive branch A prompt');
      multiBranchConv.addAssistantMessage('Inactive branch A reply');
      const branchALeaf = multiBranchConv.getSessionTree().getActiveLeafId()!;
      multiBranchConv.setNodeLabel(branchALeaf, 'abandoned-branch-a');

      multiBranchConv.navigateToTreeNode(rootAssistant.id, { editUserMessage: false });
      multiBranchConv.addUserMessage('Active branch B prompt');
      multiBranchConv.addAssistantMessage('Active branch B reply');
      const branchBLeaf = multiBranchConv.getSessionTree().getActiveLeafId()!;
      multiBranchConv.setNodeLabel(branchBLeaf, 'active-branch-b');

      const crashSnapshot = multiBranchConv.toJSON() as {
        messages: Array<Record<string, unknown>>;
        tree: ReturnType<ReturnType<ConversationManager['getSessionTree']>['toState']>;
      };
      expect(
        writeRecoveryFile(
          { messages: crashSnapshot.messages, tree: crashSnapshot.tree },
          'sess-dag-recovery',
          'Multi-branch crash',
          { surface: recoverySurface },
        ),
      ).toBe(true);

      const parsedRecovery = loadRecoveryConversation({ surface: recoverySurface }, 'sess-dag-recovery');
      expect(parsedRecovery?.tree?.entries.length).toBeGreaterThanOrEqual(6);
      expect(parsedRecovery?.tree?.activeLeafId).toBe(branchBLeaf);

      const restoredConv = new ConversationManager();
      const applyResult = applyRecoverySnapshot({
        surface: recoverySurface,
        sessionId: 'sess-dag-recovery',
        conversation: restoredConv,
        persistSnapshot: () => {},
        confirmation: confirmRecoveryRestore(true)!,
      });
      expect(applyResult.applied).toBe(true);
      expect(restoredConv.getSessionTree().getActiveLeafId()).toBe(branchBLeaf);
      const restoredLabels = restoredConv.listNodeLabels().map((item) => item.label);
      expect(restoredLabels).toContain('root-checkpoint');
      expect(restoredLabels).toContain('abandoned-branch-a');
      expect(restoredLabels).toContain('active-branch-b');
      const restoredTreePreviews = restoredConv.getTreeView().map((n) => n.preview).join('\n');
      expect(restoredTreePreviews).toContain('Inactive branch A prompt');
      expect(restoredTreePreviews).toContain('Active branch B prompt');

      // SessionTree preserves explicit activeLeafId: null across state reload, ConversationManager JSON, and recovery file round-trip
      const nullLeafTree = new SessionTree();
      nullLeafTree.appendMessage({ role: 'user', content: 'Archived branch node' });
      nullLeafTree.navigateTo(null);
      expect(nullLeafTree.getActiveLeafId()).toBeNull();
      expect(nullLeafTree.getMessages()).toHaveLength(0);

      const reloadedNullTree = new SessionTree(nullLeafTree.toState());
      expect(reloadedNullTree.getActiveLeafId()).toBeNull();
      expect(reloadedNullTree.getMessages()).toHaveLength(0);
      expect(reloadedNullTree.toState().entries).toHaveLength(1);

      const nullLeafConv = new ConversationManager();
      nullLeafConv.fromJSON({ messages: [], tree: nullLeafTree.toState() });
      expect(nullLeafConv.getSessionTree().getActiveLeafId()).toBeNull();
      expect(nullLeafConv.getSessionTree().toState().entries).toHaveLength(1);

      expect(
        writeRecoveryFile(
          { messages: [{ role: 'user', content: 'placeholder' }], tree: nullLeafTree.toState() },
          'sess-null-leaf',
          'Null leaf test',
          { surface: recoverySurface },
        ),
      ).toBe(true);
      const parsedNullLeaf = loadRecoveryConversation({ surface: recoverySurface }, 'sess-null-leaf');
      expect(parsedNullLeaf?.tree?.activeLeafId).toBeNull();
      expect(parsedNullLeaf?.tree?.entries).toHaveLength(1);

      // SessionTree.collectBranchFiles() extracts paths from batched files: [{ path }] and edits: [{ path }] tool calls
      const batchTree = new SessionTree();
      batchTree.appendMessage({
        role: 'assistant',
        content: 'Reading and editing batched files',
        toolCalls: [
          {
            id: 'tc-batch-read',
            name: 'read',
            arguments: { files: [{ path: 'src/alpha.ts' }, { path: 'src/beta.ts' }] },
          },
          {
            id: 'tc-batch-write',
            name: 'write',
            arguments: { files: [{ path: 'src/created.ts', content: 'export const x = 1;' }] },
          },
          {
            id: 'tc-batch-edit',
            name: 'edit',
            arguments: {
              edits: [
                { path: 'src/gamma.ts', find: 'a', replace: 'b' },
                { path: 'src/delta.ts', find: 'c', replace: 'd' },
              ],
            },
          },
        ],
      });
      const collected = collectBranchFiles(batchTree.getBranch());
      expect(collected.readFiles).toEqual(['src/alpha.ts', 'src/beta.ts']);
      expect(collected.modifiedFiles).toEqual(['src/created.ts', 'src/delta.ts', 'src/gamma.ts']);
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
    expect(writes[1]).toStartWith('\r> hello world\x1b[K\n');
    expect(writes[1]).not.toContain('\x1b[2A\x1b[J');
    expect(writes[1]).toContain('\x1b[2A\x1b[14G\x1b[?25h');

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
    // 1. parseSshTarget rejects option-injection hosts/users and control characters, parses IPv6, and allows '@' inside remoteCwd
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
    expect(parseSshTarget('host:/srv/my@dir')).toEqual({
      host: 'host',
      remoteCwd: '/srv/my@dir',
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

      // Batched find: { queries: [...] } including single-file path and recursive src/**/*.ts glob
      mkdirSync(join(workspaceDir, 'src', 'nested'), { recursive: true });
      writeFileSync(join(workspaceDir, 'src', 'nested', 'deep.ts'), 'export const deep = true;\n', 'utf-8');
      const findRes = await getTool('find').execute({
        queries: [
          { id: 'content-q', mode: 'content', pattern: 'after-edit' },
          { id: 'files-q', mode: 'files', patterns: ['*.ts'] },
          { id: 'single-file-q', mode: 'content', path: 'src/demo.ts', pattern: 'after-edit' },
          { id: 'recursive-glob-q', mode: 'files', patterns: ['src/**/*.ts'] },
        ],
      });
      expect(findRes.success).toBe(true);
      const findPayload = JSON.parse(findRes.output ?? '{}') as {
        results: {
          'content-q': { matches: Array<{ file: string; text: string }> };
          'files-q': { files: string[] };
          'single-file-q': { matches: Array<{ file: string; text: string }> };
          'recursive-glob-q': { files: string[] };
        };
      };
      expect(findPayload.results['content-q'].matches.some((m) => m.file === 'src/demo.ts')).toBe(true);
      expect(findPayload.results['files-q'].files).toContain('src/demo.ts');
      expect(findPayload.results['single-file-q'].matches.some((m) => m.file === 'demo.ts' && m.text.includes('after-edit'))).toBe(true);
      expect(findPayload.results['recursive-glob-q'].files).toContain('src/demo.ts');
      expect(findPayload.results['recursive-glob-q'].files).toContain('src/nested/deep.ts');

      // Ranged read on >2 MiB file & empty file without throwing
      const largeLine = `${'L'.repeat(1023)}\n`;
      writeFileSync(join(workspaceDir, 'huge.log'), `header-line-1\ntarget-line-2\ntarget-line-3\n${largeLine.repeat(2200)}`, 'utf-8');
      writeFileSync(join(workspaceDir, 'empty.txt'), '', 'utf-8');

      const rangedLargeRead = await getTool('read').execute({
        files: [
          { path: 'huge.log', range: { start: 2, end: 3 } },
          { path: 'empty.txt' },
        ],
      });
      expect(rangedLargeRead.success).toBe(true);
      const rangedLargePayload = JSON.parse(rangedLargeRead.output ?? '{}') as {
        files: Array<{ path: string; content?: string; lines?: number; error?: string }>;
        summary: { total: number; read: number; failed: number };
      };
      expect(rangedLargePayload.summary).toEqual({ total: 2, read: 2, failed: 0 });
      expect(rangedLargePayload.files[0]?.content).toContain('target-line-2');
      expect(rangedLargePayload.files[0]?.content).toContain('target-line-3');
      expect(rangedLargePayload.files[1]?.content).toBe('');
      expect(rangedLargePayload.files[1]?.lines).toBe(0);

      // Un-ranged read on >2 MiB file refuses cleanly with guidance
      const unrangedLargeRead = await getTool('read').execute({
        files: [{ path: 'huge.log' }],
      });
      expect(unrangedLargeRead.success).toBe(false);
      expect(unrangedLargeRead.error).toContain('File too large');

      // edit normalizes ./a.ts vs a.ts in one batched call, honors replace_all: true, and refuses non-UTF-8
      writeFileSync(join(workspaceDir, 'a.ts'), 'const first = 1;\nconst second = 2;\n', 'utf-8');
      const normalizedBatchEdit = await getTool('edit').execute({
        edits: [
          { path: './a.ts', find: 'first = 1', replace: 'first = 10' },
          { path: 'a.ts', find: 'second = 2', replace: 'second = 20' },
        ],
      });
      expect(normalizedBatchEdit.success).toBe(true);
      const aContents = readFileSync(join(workspaceDir, 'a.ts'), 'utf-8');
      expect(aContents).toContain('first = 10');
      expect(aContents).toContain('second = 20');

      writeFileSync(join(workspaceDir, 'repeat.ts'), 'foo + foo + foo\n', 'utf-8');
      const replaceAllEdit = await getTool('edit').execute({
        edits: [{ path: 'repeat.ts', find: 'foo', replace: 'bar', replace_all: true }],
      });
      expect(replaceAllEdit.success).toBe(true);
      expect(readFileSync(join(workspaceDir, 'repeat.ts'), 'utf-8')).toBe('bar + bar + bar\n');

      writeFileSync(join(workspaceDir, 'bad-utf8.bin'), Buffer.from([0x61, 0xff, 0xfe, 0x62]));
      const nonUtf8Edit = await getTool('edit').execute({
        edits: [{ path: 'bad-utf8.bin', find: 'a', replace: 'z' }],
      });
      expect(nonUtf8Edit.success).toBe(false);
      expect(nonUtf8Edit.error).toContain('not valid UTF-8');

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
    expect(inlineChunks.join('')).toContain('streaming token 1 + token 2');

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

    // onResize() reconciles committed prefix when narrow wrap increases line count without duplicating prior scrollback
    const chunksBeforeResize = inlineChunks.length;
    controller.onResize();
    historyLines = [
      toGridLine('finalized line 1 (part a)'),
      toGridLine('finalized line 1 (part b)'),
      toGridLine('finalized line 2 (part a)'),
      toGridLine('finalized line 2 (part b)'),
      toGridLine('streaming token 1 + token 2'),
      toGridLine('streaming line 2'),
    ];
    controller.renderFrame({
      totalHistoryLines: historyLines.length,
      immutableHistoryLines: historyLines.length,
      streamingActive: false,
      readHistorySlice: readSlice,
      footerLines,
    });
    expect(controller.committedLineCount).toBe(4);
    const postResizeOutput = inlineChunks.slice(chunksBeforeResize).join('');
    expect(postResizeOutput).not.toContain('finalized line 1');
    expect(postResizeOutput).not.toContain('finalized line 2');

    // reset() erases the rendered inline block cleanly and resets tracking
    const chunksBeforeReset = inlineChunks.length;
    controller.reset();
    const resetOutput = inlineChunks.slice(chunksBeforeReset).join('');
    expect(resetOutput).toContain('\x1b[J');

    // 2. Compositor emits \x1b[?25l when hardwareCursor transitions from defined { x, y } to undefined
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';

    const themesDir = mkdtempSync(join(tmpdir(), 'gv-wave-b-themes-'));
    try {
      // Inline mode preserves SGR colors/bold and OSC 8 hyperlinks across both history and footer,
      // rejects malformed/injected color strings & control chars in cell.char, degrades cleanly on
      // non-TTY stdout, and strips all styling in accessible mode even on a truecolor TTY.
      const styledHistoryLine: Line = [
        { char: 'H', fg: '#ff0000', bg: '', bold: true, dim: false, underline: false, italic: false, strikethrough: false, link: 'https://example.com' },
        { char: 'i', fg: '#ff0000', bg: '', bold: true, dim: false, underline: false, italic: false, strikethrough: false, link: 'https://example.com' },
        { char: ' ', fg: '', bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false },
      ];
      const hostileFooterLine: Line = [
        { char: 'X', fg: '1m\x1b]8;;javascript:alert(1)\x1b\\\x1b[8', bg: 'red', bold: false, dim: false, underline: false, italic: false, strikethrough: false, link: 'https://safe.example' },
        { char: '\x90', fg: '#00ff00', bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false, link: 'https://safe.example' },
        { char: 'Y', fg: '#00ff00', bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false, link: 'https://safe.example' },
        { char: '\n', fg: '', bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false },
      ];
      const styledChunks: string[] = [];
      const styledStdout = {
        getColorDepth: () => 24,
        write: (chunk: string | Uint8Array) => {
          styledChunks.push(String(chunk));
          return true;
        },
      } as unknown as NodeJS.WriteStream;
      const styledController = createInlineFrameController(styledStdout);
      styledController.renderFrame({
        totalHistoryLines: 1,
        immutableHistoryLines: 1,
        streamingActive: false,
        readHistorySlice: () => [styledHistoryLine],
        footerLines: [hostileFooterLine],
      });
      const styledOut = styledChunks.join('');
      // Exact coalesced SGR + OSC 8 + trimmed trailing space on history line
      expect(styledOut).toContain('\x1b[1m\x1b[38;2;255;0;0m\x1b]8;;https://example.com\x1b\\Hi\x1b]8;;\x1b\\\x1b[0m\n');
      // Hostile color payload rejected (no javascript: URL, no SGR 8, no 'edm' garbage), and \x90 cannot swallow closing OSC 8 or SGR reset
      expect(styledOut).not.toContain('javascript:');
      expect(styledOut).not.toContain('\x1b[8m');
      expect(styledOut).not.toContain('edm');
      expect(styledOut).toContain('\x1b]8;;https://safe.example\x1b\\X\x1b[38;2;0;255;0mY\x1b]8;;\x1b\\\x1b[0m\n');

      // Non-TTY stdout (no getColorDepth) degrades to plain text without ANSI/DEC 2026
      const pipedChunks: string[] = [];
      const pipedController = createInlineFrameController({
        write: (chunk: string | Uint8Array) => {
          pipedChunks.push(String(chunk));
          return true;
        },
      });
      pipedController.renderFrame({
        totalHistoryLines: 1,
        immutableHistoryLines: 1,
        streamingActive: false,
        readHistorySlice: () => [styledHistoryLine],
        footerLines: [hostileFooterLine],
      });
      const pipedOut = pipedChunks.join('');
      expect(pipedOut).toContain('Hi\n');
      expect(pipedOut).toContain('XY\n');
      expect(pipedOut).not.toContain('\x1b[');
      expect(pipedOut).not.toContain('\x1b]8;');

      // Accessible mode strips styling even on a truecolor TTY
      const accessibleChunks: string[] = [];
      const accessibleStdout = {
        getColorDepth: () => 24,
        write: (chunk: string | Uint8Array) => {
          accessibleChunks.push(String(chunk));
          return true;
        },
      } as unknown as NodeJS.WriteStream;
      const accessibleController = createInlineFrameController(accessibleStdout, { accessible: true });
      accessibleController.renderFrame({
        totalHistoryLines: 1,
        immutableHistoryLines: 1,
        streamingActive: false,
        readHistorySlice: () => [styledHistoryLine],
        footerLines: [hostileFooterLine],
      });
      const accessibleOut = accessibleChunks.join('');
      expect(accessibleOut).toContain('Hi\n');
      expect(accessibleOut).toContain('XY\n');
      expect(accessibleOut).not.toContain('\x1b[');
      expect(accessibleOut).not.toContain('\x1b]8;');

      // DiffEngine handles #rgb 3-digit hex identically to inline mode and rejects trailing-garbage hex
      const diffBuf = new TerminalBuffer(2, 1);
      diffBuf.setCell(0, 0, { char: 'A', fg: '#f0a' });
      diffBuf.setCell(1, 0, { char: 'B', fg: '#ff0000extra' });
      const diffOut = new DiffEngine({ capability: 'truecolor', syncedOutput: false }).diff(null, diffBuf);
      expect(diffOut).toContain('\x1b[38;2;255;0;170mA');
      expect(diffOut).not.toContain('\x1b[38;2;255;0;0mB');
      expect(diffOut).toContain('B');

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
      // Auto-invalidation: activeTokens() and activeTheme() MUST reflect the edited JSON BEFORE manual invalidateResolvedThemeCache()
      expect(activeTokens().accent).toBe('#778899');
      expect(activeTheme().heading1).toBe('#aabbcc');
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

    // 4. parseGitPluginSpec preserves URL userinfo '@' without splitting on it, while still splitting trailing @ref
    expect(parseGitPluginSpec('git:https://user@github.com/org/repo')).toEqual({
      url: 'https://user@github.com/org/repo',
    });
    expect(parseGitPluginSpec('git:https://user@github.com/org/repo@v1.2.3')).toEqual({
      url: 'https://user@github.com/org/repo',
      ref: 'v1.2.3',
    });

    // 5. formatPluginUpdateChangelog strips ANSI CSI, OSC, and C0 control escapes from untrusted commit messages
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
