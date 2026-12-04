// Proves: Pre:input:submit, Pre:shell:run (fail-closed), Pre:branch:navigate, and Pre:compact:manual hooks enforce deny, mutation, and failure policies accurately.
// Red when: A failing Pre:shell:run hook permits shell execution, Pre:input/Pre:branch/Pre:compact:manual drops rewrites or denials, or user /compact focus instructions are lost.
// Proves: PluginAPI.registerHook validates event patterns, deduplicates named hooks, runs callback hooks through HookDispatcher, and cleans up on unload without leaking listeners.
// Red when: Invalid hook patterns are accepted, plugin reload duplicates hook invocations, or unloading a plugin leaves stale hooks firing.
// Proves: Post:tool:* contract aligns blocking sync transform semantics with async background observers while rejecting async hooks on Pre:* decision points.
// Red when: hooks.json validation rejects an async Post:tool:* observer or permits an async Pre:shell:* or Pre:tool:* guard.
// Proves: Typed CommandContext passes HookDispatcher to /tree goto so Pre:branch:navigate blocks or overrides real conversation navigation.
// Red when: CommandContext drops hookDispatcher or /tree goto ignores Pre:branch:navigate denials or summarizeAbandoned and customSummary overrides.
// Proves: Runtime /reload honors HookWorkbench and HooksFileTrustGate by refusing untrusted hooks files and clearing stale hooks on deletion.
// Red when: /reload executes hooks from an untrusted workspace hooks.json or retains stale loaded hooks after the hooks file is deleted.
// Proves: Fail-closed Pre:shell:run and Pre:tool:* hooks reject malformed JSON, ok:false allow claims, async decision hooks, and unsafe HTTP targets.
// Red when: Malformed command output, ok:false with allow, async Pre:* registration, or non-HTTP/loopback HTTP hooks slip past fail-closed enforcement.
// Proves: Pre:llm:chat, Post:tool tainting, HookWorkbench effect simulation, callback traces, Pre:mcp:call fail-closed policy, and dispatcher multi-hook controls hold end-to-end.
// Red when: Pre:llm:chat misses resolved system prompts, Post:tool fails to taint errors, effect matchers or callback traces fail, or multi-hook merge, toggle, or unregisterExact misbehave.

import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyPostToolHookResult,
  createHookDispatcher,
  createHookWorkbench,
  firePreBranchHook,
  firePreCompactManualHook,
  firePreInputHook,
  firePreShellHook,
  getHookPointContract,
  hookDefinitionProblem,
  readHookTraceRecord,
  type HookDefinition,
} from '../platform/src/platform/hooks/index.js';
import { parseHookJsonResponse } from '../platform/src/platform/hooks/runners/command.js';
import { run as runHttpHook } from '../platform/src/platform/hooks/runners/http.js';
import { createPluginAPI } from '../platform/src/platform/plugins/api.js';
import { resolvePluginGrant } from '../platform/src/platform/runtime/plugins/manifest.js';
import { PluginInFlightTracker } from '../platform/src/platform/plugins/in-flight.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import { Orchestrator } from '../platform/src/platform/core/orchestrator.js';
import { prepareConfiguredProjectContext } from '../platform/src/platform/knowledge/project-planning/configured-project.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { ForensicsRegistry } from '../platform/src/platform/runtime/forensics/registry.js';
import { PolicyRuntimeState } from '../platform/src/platform/runtime/permissions/policy-runtime.js';
import { composeRuntimeServices } from '../platform/src/platform/runtime/services.js';
import { createBootstrapCommandShellServices } from '../platform/src/platform/runtime/shell-command-services.js';
import { createShellPathService } from '../platform/src/platform/runtime/shell-paths.js';
import { createRuntimeStore } from '../platform/src/platform/runtime/store/index.js';
import { createUiReadModels } from '../platform/src/platform/runtime/ui-read-models.js';
import { WorkspaceTrustManager, repositoryFileGate } from '../platform/src/platform/runtime/workspace-trust.js';
import { withOwnerInput } from '../platform/src/platform/security/turn-input-party.js';
import {
  getProcessUntrustedContentLedger,
  resetProcessUntrustedContentLedgerForTests,
} from '../platform/src/platform/security/untrusted-content.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import type { ToolResult } from '../platform/src/platform/types/tools.js';
import type { ChatRequest, LLMProvider } from '../platform/src/platform/providers/interface.js';
import { createRuntimeReloader } from '../terminal-shell/src/interactive-surface-helpers.js';
import {
  createSessionCommands,
  type SessionCommandContext,
  type SessionCommandPolicy,
} from '../terminal-shell/src/session-command.js';
import { seedBenchmarkCache } from './_helpers/benchmark-cache.ts';

function createMinimalSessionPolicy(): SessionCommandPolicy<SessionCommandContext> {
  return {
    workflow: {
      current() {},
      list() {},
      rename() {},
      save() {},
      fork() {},
      info() {},
      search() {},
      async review() {},
      remove() {},
    },
    async resume() {},
    async exportSaved() {},
    fileExists: () => false,
    async saveFile() {},
    async upload() {},
    branches: {
      create() {},
      list() {},
      switchTo() {},
      merge() {},
    },
    look: {
      async find() {},
      async jump() {},
      composer() {},
      async restored() {},
      blocks() {},
      bookmarks() {},
      compactions: undefined,
    },
    graphOwnTasksOnly: undefined,
    graph() {},
  };
}

describe('Wave A: bulletproof hooks system', () => {
  test('Pre:input:submit, Pre:shell:run (fail-closed), Pre:branch:navigate, and Pre:compact:manual enforce decisions and rewrites', async () => {
    const dispatcher = createHookDispatcher();

    // Pre:shell:run MUST fail closed when a hook throws or returns ok:false
    dispatcher.register('Pre:shell:*', {
      name: 'shell-crash',
      type: 'callback',
      handler: () => {
        throw new Error('policy service unreachable');
      },
    });
    const shellFailed = await firePreShellHook(dispatcher, 'sess-1', {
      command: 'echo hi',
      includeContext: true,
      workingDir: '/tmp',
    });
    expect(shellFailed.allowed).toBe(false);
    expect(shellFailed.reason).toContain('policy service unreachable');

    // Replace crashing hook with rewrite + deny check
    dispatcher.unregister('shell-crash');
    dispatcher.register('Pre:shell:run', {
      name: 'shell-rewrite',
      type: 'callback',
      handler: (event) => {
        const cmd = String(event.payload['command'] ?? '');
        if (cmd.includes('rm -rf')) return { ok: true, decision: 'deny', reason: 'dangerous shell command' };
        return { ok: true, updatedInput: { command: `${cmd} --safe` } };
      },
    });
    const shellDenied = await firePreShellHook(dispatcher, 'sess-1', {
      command: 'rm -rf /tmp/x',
      includeContext: false,
      workingDir: '/tmp',
    });
    expect(shellDenied.allowed).toBe(false);
    expect(shellDenied.reason).toBe('dangerous shell command');

    const shellRewritten = await firePreShellHook(dispatcher, 'sess-1', {
      command: 'ls',
      includeContext: true,
      workingDir: '/tmp',
    });
    expect(shellRewritten.allowed).toBe(true);
    expect(shellRewritten.command).toBe('ls --safe');

    // Pre:input:submit rewrite & context injection
    dispatcher.register('Pre:input:submit', {
      name: 'input-guard',
      type: 'callback',
      handler: (event) => ({
        ok: true,
        updatedInput: { text: `${String(event.payload['text'])} [checked]` },
        additionalContext: 'Stay concise.',
      }),
    });
    const inputOutcome = await firePreInputHook(dispatcher, 'sess-1', { text: 'Fix tests', surface: 'tui' });
    expect(inputOutcome.allowed).toBe(true);
    expect(inputOutcome.text).toBe('Fix tests [checked]');
    expect(inputOutcome.additionalContext).toBe('Stay concise.');

    // Pre:branch:navigate override + deny
    dispatcher.register('Pre:branch:navigate', {
      name: 'branch-summary-override',
      type: 'callback',
      handler: (event) => {
        if (event.payload['targetNodeId'] === 'blocked-node') {
          return { ok: true, decision: 'deny', reason: 'branch frozen' };
        }
        return { ok: true, updatedInput: { summarizeAbandoned: true, customSummary: 'Keep auth invariants' } };
      },
    });
    const branchDenied = await firePreBranchHook(dispatcher, 'sess-1', {
      targetNodeId: 'blocked-node',
      currentLeafId: 'leaf-1',
      summarizeAbandoned: false,
    });
    expect(branchDenied.allowed).toBe(false);
    expect(branchDenied.reason).toBe('branch frozen');

    const branchAllowed = await firePreBranchHook(dispatcher, 'sess-1', {
      targetNodeId: 'node-2',
      currentLeafId: 'leaf-1',
      summarizeAbandoned: false,
    });
    expect(branchAllowed.allowed).toBe(true);
    expect(branchAllowed.summarizeAbandoned).toBe(true);
    expect(branchAllowed.customSummary).toBe('Keep auth invariants');

    // Pre:compact:manual merges user /compact focus instructions with hook instructions
    dispatcher.register('Pre:compact:manual', {
      name: 'compact-focus',
      type: 'callback',
      handler: () => ({
        ok: true,
        updatedInput: {
          customInstructions: 'Preserve open test failures',
          budgetOverrides: { recentConversationBudget: 2048 },
        },
      }),
    });
    const compactOutcome = await firePreCompactManualHook(dispatcher, 'sess-1', {
      messageCount: 12,
      estimatedTokens: 40_000,
      contextWindow: 128_000,
      userInstructions: 'Keep API migration decisions',
    });
    expect(compactOutcome.allowed).toBe(true);
    expect(compactOutcome.customInstructions).toContain('Keep API migration decisions');
    expect(compactOutcome.customInstructions).toContain('Preserve open test failures');
    expect(compactOutcome.budgetOverrides?.recentConversationBudget).toBe(2048);
  });

  test('PluginAPI.registerHook validates patterns, deduplicates reloads, runs callbacks, and cleans up on unload', async () => {
    const dispatcher = createHookDispatcher();
    const cleanup: Array<() => void> = [];
    const manifest = {
      name: 'hook-audit-plugin',
      version: '1.0.0',
      description: 'Test plugin',
      entry: 'index.ts',
      capabilities: ['register.hook' as const],
    };
    const api = createPluginAPI({
      pluginName: manifest.name,
      runtimeBus: {} as never,
      commandRegistry: { register: () => {}, unregister: () => {} },
      providerRegistry: {} as never,
      toolRegistry: {} as never,
      gatewayMethods: {} as never,
      channelRegistry: {} as never,
      channelDeliveryRouter: {} as never,
      memoryEmbeddingRegistry: {} as never,
      voiceProviderRegistry: {} as never,
      mediaProviderRegistry: {} as never,
      webSearchProviderRegistry: {} as never,
      hookDispatcher: dispatcher,
      pluginConfig: {},
      cleanup,
      registrations: new PluginInFlightTracker(),
      grant: resolvePluginGrant(manifest.name, manifest, 'trusted'),
    });

    // Rejects unknown/malformed event patterns instead of silently dropping them
    expect(() => api.registerHook('pre:tool:exec', { name: 'bad-case', type: 'callback', handler: () => ({ ok: true }) })).toThrow(/not a recognized hook event point/);

    let callCount = 0;
    const unregister = api.registerHook('Pre:input:submit', {
      name: 'dedup-hook',
      type: 'callback',
      handler: () => {
        callCount += 1;
        return { ok: true, additionalContext: `call-${callCount}` };
      },
    });
    // Re-registering the same name under the same pattern deduplicates instead of firing twice
    api.registerHook('Pre:input:submit', {
      name: 'dedup-hook',
      type: 'callback',
      handler: () => {
        callCount += 1;
        return { ok: true, additionalContext: `call-${callCount}` };
      },
    });

    const first = await firePreInputHook(dispatcher, 'sess-2', { text: 'hello', surface: 'tui' });
    expect(callCount).toBe(1);
    expect(first.additionalContext).toBe('call-1');

    // Reloading file hooks must NOT drop plugin hooks, and cleanup unregisters plugin hooks cleanly
    const dir = mkdtempSync(join(tmpdir(), 'gv-hooks-reload-'));
    try {
      const hooksFile = join(dir, 'hooks.json');
      writeFileSync(hooksFile, JSON.stringify({ hooks: {} }));
      dispatcher.reloadFromFile(hooksFile);
      const afterFileReload = await firePreInputHook(dispatcher, 'sess-2', { text: 'hello', surface: 'tui' });
      expect(callCount).toBe(2);
      expect(afterFileReload.additionalContext).toBe('call-2');

      unregister();
      const afterUnload = await firePreInputHook(dispatcher, 'sess-2', { text: 'hello', surface: 'tui' });
      expect(callCount).toBe(2);
      expect(afterUnload.additionalContext).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Post:tool:* contract aligns sync transforms with async observers while Pre:* decision points refuse async', () => {
    const postTool = getHookPointContract('Post:tool:read');
    expect(postTool?.executionMode).toBe('blocking');
    expect(postTool?.canMutateInput).toBe(true);
    expect(postTool?.failurePolicy).toBe('log_only');

    // Async observer under Post:tool:* is valid
    expect(hookDefinitionProblem({ type: 'command', command: 'echo ok', async: true }, 'Post:tool:*')).toBeNull();
    // Async hook under Pre:shell:* or Pre:tool:* is refused
    expect(hookDefinitionProblem({ type: 'command', command: 'echo ok', async: true }, 'Pre:shell:*')).toContain('async');
    expect(hookDefinitionProblem({ type: 'command', command: 'echo ok', async: true }, 'Pre:tool:*')).toContain('async');
  });

  test('typed CommandContext wires HookDispatcher into /tree goto for Pre:branch:navigate deny and summary overrides', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-a-tree-cmd-'));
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
      const dispatcher = createHookDispatcher();
      const shellServices = createBootstrapCommandShellServices({
        shellPaths: services.shellPaths,
        worktreeRegistry: services.worktreeRegistry,
        sandboxSessionRegistry: services.sandboxSessionRegistry,
        readModels: createUiReadModels(services),
        forensicsRegistry: new ForensicsRegistry(),
        policyRuntimeState: new PolicyRuntimeState(),
        hookWorkbench: services.hookWorkbench,
        hookDispatcher: dispatcher,
      });
      expect(shellServices.hookDispatcher).toBe(dispatcher);

      const conversation = new ConversationManager();
      conversation.addUserMessage('Initial branch prompt');
      conversation.addAssistantMessage('Initial branch answer');
      conversation.addUserMessage('Second prompt on abandoned branch');
      conversation.addAssistantMessage('Second answer on abandoned branch');
      const firstAssistantNode = conversation.getTreeView().find((node) => node.role === 'assistant');
      expect(firstAssistantNode).toBeDefined();
      const targetNodeId = firstAssistantNode!.id;
      const leafBeforeGoto = conversation.getSessionTree().getActiveLeafId();

      const printed: string[] = [];
      const ctx: SessionCommandContext = {
        print: (msg) => { printed.push(msg); },
        hookDispatcher: shellServices.hookDispatcher,
        session: {
          runtime: { sessionId: 'sess-tree-e2e' },
          conversationManager: conversation,
        },
        ops: {
          sessionOrchestration: shellServices.ops.sessionOrchestration,
        },
      };
      const { tree } = createSessionCommands<SessionCommandContext>(createMinimalSessionPolicy());

      // 1. Denying Pre:branch:navigate hook blocks /tree goto and keeps activeLeafId unchanged
      dispatcher.register('Pre:branch:navigate', {
        name: 'tree-deny-guard',
        type: 'callback',
        handler: () => ({ ok: true, decision: 'deny', reason: 'Branch navigation frozen by policy' }),
      });
      await expect(tree.handler(['goto', targetNodeId], ctx)).rejects.toThrow('Branch navigation frozen by policy');
      expect(conversation.getSessionTree().getActiveLeafId()).toBe(leafBeforeGoto);

      // 2. Allowing Pre:branch:navigate hook overrides summarizeAbandoned + customSummary
      dispatcher.register('Pre:branch:navigate', {
        name: 'tree-deny-guard',
        type: 'callback',
        handler: () => ({
          ok: true,
          decision: 'allow',
          updatedInput: {
            summarizeAbandoned: true,
            customSummary: 'Auth boundary invariants preserved across branch hop',
          },
        }),
      });
      printed.length = 0;
      await tree.handler(['goto', targetNodeId], ctx);
      expect(printed.join('\n')).toContain(`Moved active conversation branch to ${targetNodeId}.`);
      expect(printed.join('\n')).toContain('Attached a summary of the previous branch.');
      expect(conversation.getSessionTree().getActiveLeafId()).not.toBe(leafBeforeGoto);
      const summaryEntry = conversation
        .getSessionTree()
        .toState()
        .entries
        .find((entry) => entry.type === 'branch_summary');
      expect(summaryEntry).toBeDefined();
      expect(summaryEntry?.type === 'branch_summary' ? summaryEntry.summary : '').toContain(
        'Auth boundary invariants preserved across branch hop',
      );
    } finally {
      await services.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('/reload enforces HookWorkbench + HooksFileTrustGate and clears stale hooks when a trusted file is deleted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-a-reload-trust-'));
    const homeDirectory = join(dir, 'home');
    const projectDir = join(dir, 'project');
    mkdirSync(homeDirectory, { recursive: true });
    mkdirSync(join(projectDir, '.goodvibes'), { recursive: true });

    const markerPath = join(dir, 'hook-ran.marker');
    const hooksFilePath = join(projectDir, '.goodvibes', 'hooks.json');
    const hookCommand = `touch '${markerPath}' && printf '%s' '{"ok":true,"additionalContext":"from-trusted-hooks-file"}'`;
    writeFileSync(
      hooksFilePath,
      JSON.stringify({
        hooks: {
          'Pre:input:submit': [
            {
              name: 'project-marker-hook',
              type: 'command',
              command: hookCommand,
            },
          ],
        },
      }),
      'utf-8',
    );
    chmodSync(hooksFilePath, 0o600);

    const dispatcher = createHookDispatcher({ projectRoot: projectDir });
    const configManager = new ConfigManager({
      workingDir: projectDir,
      homeDir: homeDirectory,
      surfaceRoot: 'goodvibes',
    });
    const workbench = createHookWorkbench({
      hookDispatcher: dispatcher,
      configManager,
      hooksFilePathResolver: () => hooksFilePath,
    });
    const shellPaths = createShellPathService({
      workingDirectory: projectDir,
      homeDirectory,
    });
    const trustManager = new WorkspaceTrustManager({
      shellPaths,
      surfaceRoot: 'goodvibes',
    });
    const trustGate = repositoryFileGate(trustManager, homeDirectory);
    const unbind = workbench.bindTrustGate(trustGate);

    const reload = createRuntimeReloader({
      homeDirectory,
      workingDirectory: projectDir,
      surfaceRoot: 'goodvibes',
      hooksFilePath,
      hookWorkbench: workbench,
      hookDispatcher: dispatcher,
    });

    try {
      // 1. Untrusted workspace: /reload refuses to load hooks.json and executes nothing
      const untrustedResult = await reload();
      expect(untrustedResult.hooks).toBe(0);
      expect(untrustedResult.warnings?.some((w) => w.includes('awaiting workspace trust'))).toBe(true);
      expect(dispatcher.listHooks()).toHaveLength(0);

      const untrustedFire = await firePreInputHook(dispatcher, 'sess-reload-1', {
        text: 'hello',
        surface: 'tui',
      });
      expect(existsSync(markerPath)).toBe(false);
      expect(untrustedFire.additionalContext).toBeUndefined();

      // 2. Owner trusts the workspace: /reload loads the hooks file and it executes
      const saved = await trustManager.setLevel('trusted');
      expect(saved.saved).toBe(true);
      const trustedResult = await reload();
      expect(trustedResult.hooks).toBe(1);
      expect(dispatcher.listHooks()).toHaveLength(1);

      const trustedFire = await firePreInputHook(dispatcher, 'sess-reload-2', {
        text: 'hello',
        surface: 'tui',
      });
      expect(existsSync(markerPath)).toBe(true);
      expect(trustedFire.additionalContext).toBe('from-trusted-hooks-file');

      // 3. Delete the trusted hooks file and /reload: stale loaded hooks are cleared via clearLoaded()
      rmSync(hooksFilePath);
      rmSync(markerPath);
      const afterDeleteResult = await reload();
      expect(afterDeleteResult.hooks).toBe(0);
      expect(dispatcher.listHooks()).toHaveLength(0);

      const postDeleteFire = await firePreInputHook(dispatcher, 'sess-reload-3', {
        text: 'hello',
        surface: 'tui',
      });
      expect(existsSync(markerPath)).toBe(false);
      expect(postDeleteFire.additionalContext).toBeUndefined();
    } finally {
      unbind();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fail-closed Pre:shell:run and Pre:tool:* reject malformed JSON, ok:false allow claims, async registration, and unsafe HTTP targets', async () => {
    // 1. parseHookJsonResponse strict mode rejects malformed and non-object JSON
    expect(parseHookJsonResponse('not-json', true)).toEqual({
      ok: false,
      error: 'invalid hook JSON response',
    });
    expect(parseHookJsonResponse('42', true)).toEqual({
      ok: false,
      error: 'invalid hook JSON response',
    });

    // 2. Real HookDispatcher command hooks emitting malformed/non-object JSON on Pre:shell:run fail closed
    const dispatcher = createHookDispatcher();
    dispatcher.register('Pre:shell:run', {
      name: 'malformed-stdout',
      type: 'command',
      command: `printf 'not-json'`,
    });
    const badJsonShell = await firePreShellHook(dispatcher, 'sess-strict', {
      command: 'echo hi',
      includeContext: false,
      workingDir: '/tmp',
    });
    expect(badJsonShell.allowed).toBe(false);
    expect(badJsonShell.reason).toContain('invalid hook JSON response');

    dispatcher.register('Pre:shell:run', {
      name: 'malformed-stdout',
      type: 'command',
      command: `printf '42'`,
    });
    const nonObjectShell = await firePreShellHook(dispatcher, 'sess-strict', {
      command: 'echo hi',
      includeContext: false,
      workingDir: '/tmp',
    });
    expect(nonObjectShell.allowed).toBe(false);
    expect(nonObjectShell.reason).toContain('invalid hook JSON response');

    // 3. Callback and command hooks returning { ok: false, decision: 'allow' } on Pre:tool:exec & Pre:shell:run coerce to deny
    dispatcher.clear();
    dispatcher.register('Pre:tool:exec', {
      name: 'failed-allow-callback',
      type: 'callback',
      handler: () => ({ ok: false, decision: 'allow', error: 'validator failed' }),
    });
    const preToolResult = await dispatcher.fire({
      path: 'Pre:tool:exec',
      phase: 'Pre',
      category: 'tool',
      specific: 'exec',
      sessionId: 'sess-strict',
      timestamp: Date.now(),
      payload: { command: 'ls' },
    });
    expect(preToolResult.ok).toBe(false);
    expect(preToolResult.decision).toBe('deny');

    dispatcher.register('Pre:shell:run', {
      name: 'failed-allow-shell-cmd',
      type: 'command',
      command: `printf '{"ok":false,"decision":"allow","error":"policy daemon down"}'`,
    });
    const preShellRaw = await dispatcher.fire({
      path: 'Pre:shell:run',
      phase: 'Pre',
      category: 'shell',
      specific: 'run',
      sessionId: 'sess-strict',
      timestamp: Date.now(),
      payload: { command: 'ls' },
    });
    expect(preShellRaw.ok).toBe(false);
    expect(preShellRaw.decision).toBe('deny');
    const preShellOutcome = await firePreShellHook(dispatcher, 'sess-strict', {
      command: 'ls',
      includeContext: false,
      workingDir: '/tmp',
    });
    expect(preShellOutcome.allowed).toBe(false);

    // 4. Async hooks on Pre:tool:exec (via PluginAPI) and Pre:shell:run (via dispatcher.register) are refused
    const manifest = {
      name: 'async-guard-check',
      version: '1.0.0',
      description: 'Checks async rejection',
      entry: 'index.ts',
      capabilities: ['register.hook' as const],
    };
    const api = createPluginAPI({
      pluginName: manifest.name,
      runtimeBus: {} as never,
      commandRegistry: { register: () => {}, unregister: () => {} },
      providerRegistry: {} as never,
      toolRegistry: {} as never,
      gatewayMethods: {} as never,
      channelRegistry: {} as never,
      channelDeliveryRouter: {} as never,
      memoryEmbeddingRegistry: {} as never,
      voiceProviderRegistry: {} as never,
      mediaProviderRegistry: {} as never,
      webSearchProviderRegistry: {} as never,
      hookDispatcher: dispatcher,
      pluginConfig: {},
      cleanup: [],
      registrations: new PluginInFlightTracker(),
      grant: resolvePluginGrant(manifest.name, manifest, 'trusted'),
    });
    expect(() =>
      api.registerHook('Pre:tool:exec', {
        name: 'async-pre-tool',
        type: 'callback',
        async: true,
        handler: () => ({ ok: true }),
      }),
    ).toThrow(/async/);
    expect(() =>
      dispatcher.register('Pre:shell:run', {
        name: 'async-pre-shell',
        type: 'callback',
        async: true,
        handler: () => ({ ok: true }),
      }),
    ).toThrow(/async/);

    // 5. HTTP hook runner targeting ftp:// or 127.0.0.1 without allowInternal fails closed
    const sampleEvent = {
      path: 'Pre:shell:run' as const,
      phase: 'Pre' as const,
      category: 'shell' as const,
      specific: 'run',
      sessionId: 'sess-strict',
      timestamp: Date.now(),
      payload: { command: 'ls' },
    };
    const ftpRes = await runHttpHook(
      { name: 'ftp-hook', type: 'http', url: 'ftp://example.com/hook' },
      sampleEvent,
      undefined,
      true,
    );
    expect(ftpRes.ok).toBe(false);
    expect(ftpRes.error).toContain('http hook blocked');

    const loopbackRes = await runHttpHook(
      { name: 'loopback-hook', type: 'http', url: 'http://127.0.0.1/hook' },
      sampleEvent,
      undefined,
      true,
    );
    expect(loopbackRes.ok).toBe(false);
    expect(loopbackRes.error).toContain('http hook blocked');

    dispatcher.clear();
    dispatcher.register('Pre:shell:run', {
      name: 'loopback-shell-guard',
      type: 'http',
      url: 'http://127.0.0.1/hook',
    });
    const httpShellFailClosed = await firePreShellHook(dispatcher, 'sess-strict', {
      command: 'echo ok',
      includeContext: false,
      workingDir: '/tmp',
    });
    expect(httpShellFailClosed.allowed).toBe(false);
  });

  test('Pre:llm:chat, applyPostToolHookResult tainting, HookWorkbench.simulate effects, callback trace, Pre:mcp:call, and dispatcher controls work end-to-end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave-a-e2e-'));
    const workingDir = join(dir, 'workspace');
    const homeDirectory = join(dir, 'home');
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(homeDirectory, { recursive: true });
    seedBenchmarkCache(homeDirectory, 'goodvibes');

    const configManager = new ConfigManager({ workingDir, homeDir: homeDirectory, surfaceRoot: 'goodvibes-test' });
    await prepareConfiguredProjectContext(configManager, workingDir, undefined, { activate: true });
    const runtimeBus = new RuntimeEventBus();
    const runtimeOpts = {
      configManager,
      runtimeBus,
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

    const dispatcher = createHookDispatcher();
    const capturedRequests: ChatRequest[] = [];
    const seenSystemPrompts: string[] = [];

    const fakeProvider: LLMProvider = {
      name: 'wave-a-fake',
      models: ['wave-a-model'],
      credentialAuthority: 'anonymous',
      async chat(request: ChatRequest) {
        capturedRequests.push(request);
        return {
          content: 'Model response ok.',
          toolCalls: [],
          usage: { inputTokens: 20, outputTokens: 5 },
          stopReason: 'completed',
        };
      },
    };
    services.providerRegistry.registerRuntimeProvider({
      provider: fakeProvider,
      models: [
        {
          id: 'wave-a-model',
          provider: 'wave-a-fake',
          registryKey: 'wave-a-fake:wave-a-model',
          displayName: 'Wave A Fake',
          description: 'Wave A test provider',
          contextWindow: 32_000,
          tier: 'standard',
          selectable: true,
          capabilities: { toolCalling: true, codeEditing: true, reasoning: false, multimodal: false },
        },
      ],
      replace: true,
    });
    services.providerRegistry.setCurrentModel('wave-a-fake:wave-a-model');

    const conversation = new ConversationManager();
    const toolRegistry = new ToolRegistry();
    const orchestrator = new Orchestrator({
      conversation,
      getViewportHeight: () => 24,
      scrollToEnd: () => {},
      toolRegistry,
      permissionManager: services.permissionManager,
      getSystemPrompt: () => 'BASE_RESOLVED_SYSTEM_PROMPT_WAVE_A',
      hookDispatcher: dispatcher,
      runtimeBus,
      sessionId: 'sess-wave-a-llm',
      services: {
        agentManager: services.agentManager,
        contractRunner: null,
      },
    });
    orchestrator.setCoreServices({
      configManager,
      providerRegistry: services.providerRegistry,
    });

    resetProcessUntrustedContentLedgerForTests();
    try {
      // 1. Real Pre:llm:chat runs AFTER resolvedSystemPrompt and mutates outgoing request
      dispatcher.register('Pre:llm:chat', {
        name: 'llm-mutate-hook',
        type: 'callback',
        handler: (event) => {
          seenSystemPrompts.push(String(event.payload['systemPrompt'] ?? ''));
          return {
            ok: true,
            updatedInput: { systemPrompt: 'HOOK_OVERRIDDEN_SYSTEM_PROMPT' },
            additionalContext: 'HOOK_LLM_ADDITIONAL_CONTEXT',
          };
        },
      });
      await withOwnerInput(() => orchestrator.handleUserInput('Hello from Wave A'));
      expect(seenSystemPrompts).toHaveLength(1);
      expect(seenSystemPrompts[0]).toContain('BASE_RESOLVED_SYSTEM_PROMPT_WAVE_A');
      expect(capturedRequests).toHaveLength(1);
      expect(capturedRequests[0]?.systemPrompt).toContain('HOOK_OVERRIDDEN_SYSTEM_PROMPT');
      const outgoingSerialized = JSON.stringify(capturedRequests[0]?.messages ?? []);
      expect(outgoingSerialized).toContain('HOOK_LLM_ADDITIONAL_CONTEXT');

      // Denying Pre:llm:chat stops the turn before reaching the provider
      dispatcher.register('Pre:llm:chat', {
        name: 'llm-mutate-hook',
        type: 'callback',
        handler: () => ({ ok: true, decision: 'deny', reason: 'Blocked outgoing LLM turn' }),
      });
      await withOwnerInput(() => orchestrator.handleUserInput('Should be blocked'));
      expect(capturedRequests).toHaveLength(1);

      // 2. applyPostToolHookResult sets success: false on updatedInput.error and records taint in process ledger
      const initialFetchResult: ToolResult = {
        callId: 'call-fetch-1',
        success: true,
        output: 'original page body',
      };
      const postTransformed = applyPostToolHookResult(
        'fetch',
        initialFetchResult,
        {
          ok: true,
          updatedInput: { output: 'hook-rewritten-body', error: 'hook-flagged-violation' },
          additionalContext: 'hook-extra-untrusted-note',
        },
      );
      expect(postTransformed.success).toBe(false);
      expect(postTransformed.error).toBe('hook-flagged-violation');
      expect(postTransformed.output).toContain('hook-rewritten-body');
      expect(postTransformed.output).toContain('hook-extra-untrusted-note');

      const ledgerEntries = getProcessUntrustedContentLedger().ingestedThisTurn();
      const postHookEntry = ledgerEntries.find((entry) => entry.origin === 'post-tool-hook:fetch');
      expect(postHookEntry).toBeDefined();
      expect(postHookEntry?.content).toContain('hook-rewritten-body');
      expect(postHookEntry?.content).toContain('hook-flagged-violation');
      expect(postHookEntry?.content).toContain('hook-extra-untrusted-note');

      // 3. HookWorkbench.simulate('Pre:tool:exec', { tool: 'exec', effects: ['exec'] }) matches effect:exec
      const simHooksPath = join(dir, 'sim-hooks.json');
      writeFileSync(
        simHooksPath,
        JSON.stringify({
          hooks: {
            'Pre:tool:*': [
              {
                name: 'effect-exec-guard',
                type: 'command',
                matcher: 'effect:exec',
                command: 'echo ok',
              },
            ],
          },
        }),
        'utf-8',
      );
      const simWorkbench = createHookWorkbench({
        hookDispatcher: createHookDispatcher(),
        configManager,
        hooksFilePathResolver: () => simHooksPath,
      });
      simWorkbench.loadManagedConfig(simHooksPath);
      const matchedSim = simWorkbench.simulate('Pre:tool:exec', { tool: 'exec', effects: ['exec'] });
      expect(matchedSim.matchedHooks.map((h) => h.name)).toContain('effect-exec-guard');
      const unmatchedSim = simWorkbench.simulate('Pre:tool:read', { tool: 'read', effects: ['read'] });
      expect(unmatchedSim.matchedHooks.map((h) => h.name)).not.toContain('effect-exec-guard');

      // 4. trace-words HOOK_TYPES includes 'callback' & Pre:mcp:call contract is fail_closed
      const callbackTrace = readHookTraceRecord({
        id: 'trace-cb-1',
        at: 1_760_000_000_000,
        program: 'tui',
        point: 'Pre:input:submit',
        on: 'submit',
        hook: 'cb-auditor',
        type: 'callback',
        pattern: 'Pre:input:submit',
        ok: true,
        durationMs: 3,
        background: false,
      });
      expect(callbackTrace).toBeDefined();
      expect(callbackTrace?.type).toBe('callback');
      expect(getHookPointContract('Pre:mcp:call')?.failurePolicy).toBe('fail_closed');

      // 5. Multi-hook updatedInput shallow merge preserves earlier keys; enableHook/disableHook act across patterns; unregisterExact removes only (pattern, def)
      const controlDispatcher = createHookDispatcher();
      controlDispatcher.register('Pre:compact:manual', {
        name: 'merge-first',
        type: 'callback',
        handler: () => ({ ok: true, updatedInput: { customInstructions: 'From hook 1' } }),
      });
      controlDispatcher.register('Pre:compact:manual', {
        name: 'merge-second',
        type: 'callback',
        handler: () => ({ ok: true, updatedInput: { summary: 'Summary from hook 2' } }),
      });
      const merged = await controlDispatcher.fire({
        path: 'Pre:compact:manual',
        phase: 'Pre',
        category: 'compact',
        specific: 'manual',
        sessionId: 'sess-merge',
        timestamp: Date.now(),
        payload: {},
      });
      expect(merged.updatedInput?.['customInstructions']).toBe('From hook 1');
      expect(merged.updatedInput?.['summary']).toBe('Summary from hook 2');

      let multiPatternHits = 0;
      const multiInputDef: HookDefinition = {
        name: 'multi-pattern-hook',
        type: 'callback',
        handler: () => {
          multiPatternHits += 1;
          return { ok: true, additionalContext: 'multi-input' };
        },
      };
      const multiBranchDef: HookDefinition = {
        name: 'multi-pattern-hook',
        type: 'callback',
        handler: () => {
          multiPatternHits += 1;
          return { ok: true, additionalContext: 'multi-branch' };
        },
      };
      const siblingInputDef: HookDefinition = {
        name: 'sibling-input-hook',
        type: 'callback',
        handler: () => ({ ok: true, additionalContext: 'sibling' }),
      };
      controlDispatcher.register('Pre:input:submit', multiInputDef);
      controlDispatcher.register('Pre:input:submit', siblingInputDef);
      controlDispatcher.register('Pre:branch:navigate', multiBranchDef);

      expect(controlDispatcher.disableHook('multi-pattern-hook')).toBe(true);
      await firePreInputHook(controlDispatcher, 'sess-toggle', { text: 'a', surface: 'tui' });
      await firePreBranchHook(controlDispatcher, 'sess-toggle', { targetNodeId: 'n1', currentLeafId: null, summarizeAbandoned: false });
      expect(multiPatternHits).toBe(0);

      expect(controlDispatcher.enableHook('multi-pattern-hook')).toBe(true);
      await firePreInputHook(controlDispatcher, 'sess-toggle', { text: 'b', surface: 'tui' });
      await firePreBranchHook(controlDispatcher, 'sess-toggle', { targetNodeId: 'n1', currentLeafId: null, summarizeAbandoned: false });
      expect(multiPatternHits).toBe(2);

      // unregisterExact removes ONLY the exact (pattern, def) object, leaving other patterns and sibling defs intact
      expect(controlDispatcher.unregisterExact('Pre:branch:navigate', multiInputDef)).toBe(false);
      expect(controlDispatcher.unregisterExact('Pre:input:submit', multiInputDef)).toBe(true);
      const afterUnregisterInput = await firePreInputHook(controlDispatcher, 'sess-toggle', { text: 'c', surface: 'tui' });
      expect(afterUnregisterInput.additionalContext).toBe('sibling');
      expect(multiPatternHits).toBe(2);
      await firePreBranchHook(controlDispatcher, 'sess-toggle', { targetNodeId: 'n1', currentLeafId: null, summarizeAbandoned: false });
      expect(multiPatternHits).toBe(3);
    } finally {
      resetProcessUntrustedContentLedgerForTests();
      orchestrator.dispose();
      await services.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
