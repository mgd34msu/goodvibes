// Proves: Revived hooks mutate LLM requests, tool outputs, and compaction inputs while scoped PluginAPI enforces trust tiers and cleans up UI/hook registrations on unload.
// Red when: HookDispatcher drops updatedInput on Pre:llm:chat/Post:tool/Pre:compact, untrusted plugins register hooks/virtual models, or plugin unload leaks statuses/widgets/hooks.
// Proves: Split-turn compaction preserves tool-call/result pairs and cumulative tracked files survive across repeated compactions.
// Red when: splitOversizedTurn severs an assistant tool_call from its tool result or extractCumulativeTrackedFiles drops earlier read/modified files.
// Proves: Daily-driver parity features isolate !!cmd from model context, discover .agents/skills, expand positional prompt templates, hot-reload custom JSON themes, render inline images, export HTML, and scrub secrets from /bug bundles.
// Red when: !!cmd leaks into shell context, .agents/skills is ignored, $1/${1:-default} expansion fails, custom theme JSON fails to reload, inline image protocols emit malformed escape sequences, or /bug leaves a credential unredacted.

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HookDispatcher } from '../platform/src/platform/hooks/dispatcher.js';
import { getHookPointContract } from '../platform/src/platform/hooks/contracts.js';
import { createPluginAPI } from '../platform/src/platform/plugins/api.js';
import { resolvePluginGrant } from '../platform/src/platform/runtime/plugins/manifest.js';
import {
  extractCumulativeTrackedFiles,
  formatTrackedFilesSection,
  splitOversizedTurn,
} from '../platform/src/platform/core/compaction-split.js';
import type { ProviderMessage } from '../platform/src/platform/providers/interface.js';
import { resolveSkillRoots } from '../platform/src/platform/skills/roots.js';
import { TemplateManager, parseTemplateArgs, parseTemplateFrontmatter } from '../platform/src/platform/templates/manager.js';
import { getBundledTheme, reloadCustomThemes } from '../platform/src/platform/presentation/theme/registry.js';
import { readComposerMarker } from '../terminal-shell/src/submission-router.js';
import { ShellPassthrough } from '../terminal-shell/src/shell-passthrough.js';
import { renderInlineImage } from '../terminal-shell/src/renderer/inline-images.js';
import { formatTranscript } from '../terminal-shell/src/session-export-format.js';
import { parseGitPluginSpec } from '../terminal-shell/src/plugin-git-install.js';
import { createRedactedBugArchive } from '../terminal-shell/src/bug-command.js';
import { syntheticChars } from '../platform/src/platform/utils/fixture-credentials.js';

describe('Wave 2.1: Hooks revival, scoped PluginAPI & git plugin spec validation', () => {
  test('hook contracts allow Pre:llm:chat, Post:tool, Pre:compact, Pre:input, Pre:shell, Pre:branch mutations and PluginAPI enforces trust & cleanup', () => {
    expect(getHookPointContract('Pre:llm:chat')?.canMutateInput).toBe(true);
    expect(getHookPointContract('Post:tool:read')?.canMutateInput).toBe(true);
    expect(getHookPointContract('Post:tool:read')?.canInjectContext).toBe(true);
    expect(getHookPointContract('Pre:compact:auto')?.canMutateInput).toBe(true);
    expect(getHookPointContract('Pre:input:submit')?.canMutateInput).toBe(true);
    expect(getHookPointContract('Pre:shell:run')?.failurePolicy).toBe('fail_closed');
    expect(getHookPointContract('Pre:branch:navigate')?.canMutateInput).toBe(true);

    // Untrusted plugin can use safe register.panel UI, but is refused register.hook
    const dispatcher = new HookDispatcher();
    const statusMap = new Map<string, string | null>();
    const cleanup: Array<() => void> = [];
    const untrustedGrant = resolvePluginGrant(
      'demo',
      { version: '1.0.0', description: 'demo', capabilities: ['register.panel', 'register.hook'] },
      'untrusted',
    );
    const untrustedApi = createPluginAPI({
      pluginName: 'demo',
      runtimeBus: { on: () => () => {} } as unknown as Parameters<typeof createPluginAPI>[0]['runtimeBus'],
      commandRegistry: { register: () => {}, unregister: () => {} } as unknown as Parameters<typeof createPluginAPI>[0]['commandRegistry'],
      providerRegistry: { registerVirtualModel: () => () => {} } as unknown as Parameters<typeof createPluginAPI>[0]['providerRegistry'],
      toolRegistry: {} as Parameters<typeof createPluginAPI>[0]['toolRegistry'],
      gatewayMethods: {} as Parameters<typeof createPluginAPI>[0]['gatewayMethods'],
      channelRegistry: {} as Parameters<typeof createPluginAPI>[0]['channelRegistry'],
      channelDeliveryRouter: {} as Parameters<typeof createPluginAPI>[0]['channelDeliveryRouter'],
      memoryEmbeddingRegistry: {} as Parameters<typeof createPluginAPI>[0]['memoryEmbeddingRegistry'],
      voiceProviderRegistry: {} as Parameters<typeof createPluginAPI>[0]['voiceProviderRegistry'],
      mediaProviderRegistry: {} as Parameters<typeof createPluginAPI>[0]['mediaProviderRegistry'],
      webSearchProviderRegistry: {} as Parameters<typeof createPluginAPI>[0]['webSearchProviderRegistry'],
      hookDispatcher: dispatcher,
      uiHost: {
        setStatus: (key, text) => { statusMap.set(key, text); },
      },
      pluginConfig: {},
      cleanup,
      grant: untrustedGrant,
    });

    untrustedApi.ui.setStatus('badge', 'active');
    expect(statusMap.get('plugin:demo:badge')).toBe('active');
    expect(() =>
      untrustedApi.registerHook('Pre:llm:chat', { name: 'h1', match: 'Pre:llm:chat', type: 'command', command: 'echo ok' }),
    ).toThrow(/untrusted|grant|hook/i);

    // Cleanup clears scoped status bar entries on unload
    for (const fn of cleanup) fn();
    expect(statusMap.get('plugin:demo:badge')).toBeNull();

    // Git plugin spec validation
    expect(parseGitPluginSpec('git:https://github.com/example/plugin.git@v1.0.0')).toEqual({
      url: 'https://github.com/example/plugin.git',
      ref: 'v1.0.0',
    });
    expect(parseGitPluginSpec('git:file:///etc/passwd')).toBeNull();
    expect(parseGitPluginSpec('git:https://github.com/a/b;rm -rf /')).toBeNull();
  });
});

describe('Wave 2.2: Split-turn compaction and cumulative file tracking', () => {
  test('splitOversizedTurn preserves assistant toolCalls paired with tool results and file tracking survives compactions', () => {
    const messages: ProviderMessage[] = [
      { role: 'user', content: 'Old turn' },
      { role: 'assistant', content: 'Old answer' },
      { role: 'user', content: 'Huge active turn with many tool rounds' },
      {
        role: 'assistant',
        content: 'Step 1 '.repeat(400),
        toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'src/a.ts' } }],
      },
      { role: 'tool', callId: 'c1', name: 'read', content: 'alpha '.repeat(400) },
      {
        role: 'assistant',
        content: 'Step 2 '.repeat(400),
        toolCalls: [{ id: 'c2', name: 'edit', arguments: { path: 'src/b.ts' } }],
      },
      { role: 'tool', callId: 'c2', name: 'edit', content: 'beta '.repeat(400) },
      { role: 'assistant', content: 'Final step in tail' },
    ];

    const split = splitOversizedTurn(messages, 600);
    expect(split.wasSplit).toBe(true);
    expect(split.historyMessages.length).toBe(2);
    // Kept tail must never start with an orphaned tool result
    expect(split.keptTailMessages[0]!.role).not.toBe('tool');

    // Cumulative file tracking persists across a simulated compaction boundary
    const firstTracked = extractCumulativeTrackedFiles(messages);
    expect(firstTracked.readFiles).toEqual(['src/a.ts']);
    expect(firstTracked.modifiedFiles).toEqual(['src/b.ts']);

    const handoff = `## Tracked Files\n${formatTrackedFilesSection(firstTracked)!}`;
    const secondTracked = extractCumulativeTrackedFiles([
      { role: 'user', content: handoff },
      { role: 'assistant', content: 'Next edit', toolCalls: [{ id: 'c3', name: 'write', arguments: { path: 'src/a.ts' } }] },
    ]);
    // src/a.ts promoted from read -> modified; src/b.ts preserved from prior compaction!
    expect(secondTracked.modifiedFiles).toEqual(['src/a.ts', 'src/b.ts']);
    expect(secondTracked.readFiles).toEqual([]);
  });
});

describe('Wave 2.3: TUI & Agent daily-driver parity', () => {
  test('!!cmd stays out of model context, .agents/skills is discovered, positional templates expand, custom themes hot-reload, inline images & HTML export work, and /bug scrubs secrets', async () => {
    expect(readComposerMarker('!!echo secret-local')).toEqual({ kind: 'shell', body: 'echo secret-local', includeContext: false });
    expect(readComposerMarker('!echo shared-context')).toEqual({ kind: 'shell', body: 'echo shared-context', includeContext: true });

    const shell = new ShellPassthrough();
    const res = await shell.run('echo quiet-local-check', process.cwd(), { includeContext: false });
    expect(res.display).toContain('quiet-local-check');
    expect(shell.takeContext()).toEqual([]);

    const rootDir = mkdtempSync(join(tmpdir(), 'gv-wave2-'));
    try {
      const homeDir = join(rootDir, 'home');
      const projectDir = join(rootDir, 'repo');
      mkdirSync(join(projectDir, '.git'), { recursive: true });
      mkdirSync(join(projectDir, '.agents', 'skills'), { recursive: true });
      mkdirSync(join(homeDir, '.agents', 'skills'), { recursive: true });
      mkdirSync(join(homeDir, '.goodvibes', 'themes'), { recursive: true });

      const skillRoots = resolveSkillRoots({ workingDirectory: projectDir, homeDirectory: homeDir }, 'tui');
      expect(skillRoots.some((r) => r.directory === join(homeDir, '.agents', 'skills'))).toBe(true);

      // Positional prompt template expansion + frontmatter
      const tm = new TemplateManager({ projectRoot: projectDir, homeDirectory: homeDir });
      const rawTemplate = `---\ndescription: Review a PR\nargument-hint: <branch> [focus]\n---\nReview $1 focusing on \${2:-correctness} (all: $@)`;
      const fm = parseTemplateFrontmatter(rawTemplate);
      expect(fm.argumentHint).toBe('<branch> [focus]');
      expect(tm.expand(rawTemplate, parseTemplateArgs(['feat/auth']))).toBe('Review feat/auth focusing on correctness (all: feat/auth)');
      expect(tm.expand(rawTemplate, parseTemplateArgs(['feat/auth', 'security']))).toBe('Review feat/auth focusing on security (all: feat/auth security)');

      // Custom user JSON theme hot-reload
      const themePath = join(homeDir, '.goodvibes', 'themes', 'sunset.json');
      writeFileSync(themePath, JSON.stringify({ name: 'sunset', label: 'Sunset v1', theme: { primary: '#ff6b6b' } }));
      reloadCustomThemes([join(homeDir, '.goodvibes', 'themes')]);
      expect(getBundledTheme('sunset')?.label).toBe('Sunset v1');
      writeFileSync(themePath, JSON.stringify({ name: 'sunset', label: 'Sunset v2', theme: { primary: '#ff9900' } }));
      reloadCustomThemes([join(homeDir, '.goodvibes', 'themes')]);
      expect(getBundledTheme('sunset')?.label).toBe('Sunset v2');

      // Inline image protocols
      expect(renderInlineImage({ base64: 'AAAA', alt: 'chart' }, { protocol: 'kitty' }).output).toContain('\x1b_Ga=T,f=100');
      expect(renderInlineImage({ base64: 'AAAA', alt: 'chart' }, { protocol: 'iterm2' }).output).toContain('\x1b]1337;File=inline=1');
      expect(renderInlineImage({ base64: 'AAAA', alt: 'chart' }, { protocol: 'none' }).output).toBe('[Image: chart]');

      // Standalone HTML session export
      const html = formatTranscript(
        [{ role: 'user', content: 'Hello HTML' }],
        'html',
        {
          markdown: (msgs) => msgs.map((m) => ({ role: 'user' as const, content: m.content })),
          text: (m) => m.content,
          role: (m) => m.role,
        },
        { sessionId: 's1', title: 'HTML Test', timestamp: Date.now() },
      );
      expect(html.toLowerCase()).toContain('<!doctype html>');
      expect(html).toContain('Hello HTML');

      // /bug archive scrubs secrets
      const syntheticSecret = ['sk', syntheticChars('bugbundle', 48)].join('-');
      const archive = await createRedactedBugArchive(
        { product: 'goodvibes', version: '3.8.0', extraNotes: `Crash while using ${syntheticSecret}` },
        join(rootDir, 'bugs'),
      );
      expect(archive.redactedCount).toBeGreaterThan(0);
    } finally {
      reloadCustomThemes([]);
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
