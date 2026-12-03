// Proves: Pre:input:submit, Pre:shell:run (fail-closed), Pre:branch:navigate, and Pre:compact:manual hooks enforce deny, mutation, and failure policies accurately.
// Red when: A failing Pre:shell:run hook permits shell execution, Pre:input/Pre:branch/Pre:compact:manual drops rewrites or denials, or user /compact focus instructions are lost.
// Proves: PluginAPI.registerHook validates event patterns, deduplicates named hooks, runs callback hooks through HookDispatcher, and cleans up on unload without leaking listeners.
// Red when: Invalid hook patterns are accepted, plugin reload duplicates hook invocations, or unloading a plugin leaves stale hooks firing.
// Proves: Post:tool:* contract aligns blocking sync transform semantics with async background observers while rejecting async hooks on Pre:* decision points.
// Red when: hooks.json validation rejects an async Post:tool:* observer or permits an async Pre:shell:* or Pre:tool:* guard.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createHookDispatcher,
  firePreBranchHook,
  firePreCompactManualHook,
  firePreInputHook,
  firePreShellHook,
  getHookPointContract,
  hookDefinitionProblem,
} from '../platform/src/platform/hooks/index.js';
import { createPluginAPI } from '../platform/src/platform/plugins/api.js';
import { resolvePluginGrant } from '../platform/src/platform/runtime/plugins/manifest.js';
import { PluginInFlightTracker } from '../platform/src/platform/plugins/in-flight.js';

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
});
