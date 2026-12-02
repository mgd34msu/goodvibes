// Proves: Provider display labels, status-line notice severity, CommandPalette v2 pinning/ordering, offline docs slicing, pre-compaction rollback snapshots, nestedOnly agent tool deduplication, and payment veto Hold for approval work end to end.
// Red when: AIHubMix label breaks, warning notices lose their prefix or fail to clear on reconnect, palette v1 upgrade or Ctrl+F pinning fails, docs CLI slicing errors, compaction snapshots fail to restore, duplicate agent tools leak to models, or payment veto hold breaks silence invariants.

import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerDisplayLabel } from '../platform/src/platform/providers/provider-labels.js';
import {
  ConversationManager,
  SessionLineageTracker,
  configureCompactionSnapshotDir,
  deleteSessionCompactionSnapshots,
  getCompactionSnapshot,
  listCompactionSnapshots,
  recordCompactionSnapshot,
  resetCompactionSnapshotsForTests,
} from '@goodvibes/engine/platform/platform/core';
import { ToolRegistry } from '@goodvibes/engine/platform/platform/tools';
import {
  APPROVAL_GATE,
  VETO_WINDOW,
  advanceVeto,
} from '../platform/src/platform/payments/windows.js';
import {
  inboxAnswer,
  purchaseInboxItem,
} from '../platform/src/platform/payments/host/notifier.js';
import { presentInboxAsk } from '../platform/src/platform/permissions/ask-presentation.js';
import { renderStatusLine } from '../terminal-shell/src/renderer/status-line.js';
import {
  dismissStaleDaemonOfflineNotices,
  highestUnreadNoticeLevel,
} from '../terminal-shell/src/renderer/shell-footer.js';
import {
  CommandPalette,
  buildPaletteEntries,
  isPalettePinned,
  openCommandPaletteOn,
  recordPaletteUse,
  resetPaletteUsageForTests,
  togglePalettePin,
  type PaletteCommand,
} from '../terminal-shell/src/command-palette.js';
import { registerAgentAutonomyScheduleTool } from '../terminal-shell/src/agent-turn/autonomy-schedule-tool.js';
import { registerAgentReminderScheduleTool } from '../terminal-shell/src/agent-turn/reminder-schedule-tool.js';
import { registerAgentScheduleEditTool } from '../terminal-shell/src/agent-turn/schedule-edit-tool.js';
import { registerAgentScheduleTool } from '../terminal-shell/src/agent-turn/schedule-tool.js';

function lineText(line: readonly { readonly char: string }[]): string {
  return line.map((cell) => cell.char).join('');
}

describe('Audit UX/DX/AX improvements', () => {
  test('providerDisplayLabel humanizes aihubmix to AIHubMix', () => {
    expect(providerDisplayLabel('aihubmix')).toBe('AIHubMix');
    expect(providerDisplayLabel('openai')).toBe('OpenAI');
  });

  test('status line prefixes warning/critical notices with ! and auto-dismisses stale daemon offline notices', () => {
    const infoLine = lineText(renderStatusLine({
      width: 120,
      notices: { count: 1, subject: 'Build complete', level: 'info' },
    }));
    const warnLine = lineText(renderStatusLine({
      width: 120,
      notices: { count: 1, subject: '[Daemon] connection refused', level: 'warning' },
    }));
    expect(infoLine).toContain('1 notice: Build complete');
    expect(infoLine).not.toContain('! 1 notice');
    expect(warnLine).toContain('! 1 notice: [Daemon] connection refused');

    interface FakeEntry {
      readonly key: string;
      readonly level: 'info' | 'warning' | 'critical';
      readonly title: string;
      readonly body?: string;
      read: boolean;
    }
    const entries: FakeEntry[] = [
      { key: 'n1', level: 'warning', title: '[Daemon] connection refused on 127.0.0.1:3421', read: false },
      { key: 'n2', level: 'info', title: 'Build finished', read: false },
    ];
    const dismissed: string[] = [];
    const fakeFeed = {
      list: () => entries.filter((e) => !e.read),
      isUnread: (entry: FakeEntry) => !entry.read,
      dismiss: (key: string) => {
        const hit = entries.find((e) => e.key === key);
        if (!hit || hit.read) return false;
        hit.read = true;
        dismissed.push(key);
        return true;
      },
    };
    expect(highestUnreadNoticeLevel(fakeFeed)).toBe('warning');
    expect(dismissStaleDaemonOfflineNotices(fakeFeed)).toBe(1);
    expect(dismissed).toEqual(['n1']);
    expect(highestUnreadNoticeLevel(fakeFeed)).toBe('info');
  });

  test('CommandPalette v2 loads legacy v1 usage, supports pinning (Ctrl+F), and prioritizes Pinned > Recent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-palette-test-'));
    const usagePath = join(dir, 'palette-usage.json');
    try {
      resetPaletteUsageForTests();
      // Legacy v1 flat count map
      writeFileSync(usagePath, JSON.stringify({ sessions: 7, status: 2 }), 'utf8');

      const commands: PaletteCommand[] = [
        { name: 'status', description: 'Show daemon status' },
        { name: 'sessions', description: 'Browse saved sessions' },
        { name: 'models', description: 'Switch model' },
        { name: 'settings', description: 'Open settings' },
      ];

      let opened: CommandPalette | null = null;
      openCommandPaletteOn({
        commands: () => commands,
        categories: () => new Map(),
        shortcuts: () => [],
        usageFile: usagePath,
        modals: {
          top: () => opened,
          push: (modal: unknown) => { opened = modal as CommandPalette; },
          close: () => { opened = null; },
          requestRender: () => {},
        } as never,
        render: () => {},
        run: () => Promise.resolve(),
        fill: () => {},
      } as never);
      expect(opened).not.toBeNull();

      expect(togglePalettePin('models')).toBe(true);
      expect(isPalettePinned('models')).toBe(true);
      recordPaletteUse('sessions');

      const palette = new CommandPalette({
        entries: buildPaletteEntries(commands, new Map()),
        onRun: () => {},
      });
      const sections = palette.sections();
      expect(sections[0]?.group).toBe('Pinned');
      expect(sections[0]?.entries.map((e) => e.id)).toEqual(['models']);
      expect(sections[1]?.group).toBe('Recent');
      expect(sections[1]?.entries[0]?.id).toBe('sessions');

      // Ctrl+F unpins currently selected entry ('models')
      palette.handleToken(
        { type: 'key', logicalName: 'f', ctrl: true, alt: false, shift: false, raw: '\x06' } as never,
        { close: () => {}, requestRender: () => {} } as never,
      );
      expect(isPalettePinned('models')).toBe(false);
    } finally {
      resetPaletteUsageForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('goodvibes docs CLI lists sections, slices by token budget, and returns JSON', () => {
    const repoRoot = join(import.meta.dir, '../../..');
    const tuiMain = join(repoRoot, 'products/tui/src/main.ts');

    const listOut = execFileSync(process.execPath, [tuiMain, 'docs', '--list'], { cwd: repoRoot, encoding: 'utf8' });
    expect(listOut).toContain('GoodVibes documentation index');

    const sliceOut = execFileSync(process.execPath, [tuiMain, 'docs', 'permissions', '--limit-tokens', '250'], { cwd: repoRoot, encoding: 'utf8' });
    expect(sliceOut).toContain('--offset');

    const jsonOut = execFileSync(process.execPath, [tuiMain, 'docs', 'permissions', '--limit-tokens', '150', '--json'], { cwd: repoRoot, encoding: 'utf8' });
    const parsed = JSON.parse(jsonOut) as { section: { id: string }; remainingBytes: number; next: string | null };
    expect(parsed.section.id).toContain('permissions');
    expect(parsed.remainingBytes).toBeGreaterThan(0);
    expect(parsed.next).toContain('--offset');
  });

  test('pre-compaction snapshots persist to disk and restore conversation + lineage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-compaction-snaps-'));
    try {
      resetCompactionSnapshotsForTests();
      configureCompactionSnapshotDir(dir);

      const conv = new ConversationManager();
      conv.addUserMessage('Build the release checklist');
      conv.addAssistantMessage('Sure, checking tests and changelog first.');
      const lineage = new SessionLineageTracker();
      lineage.setOriginalTask('Build the release checklist');
      lineage.addCompactionEntry('manual compact #1');

      const snap = recordCompactionSnapshot({
        sessionId: 'sess-rollback-1',
        timestamp: Date.now(),
        trigger: 'manual',
        strategy: 'structured',
        messagesBefore: 2,
        messagesAfter: 1,
        tokensBeforeEstimate: 1200,
        tokensAfterEstimate: 250,
        before: conv.toJSON() as Record<string, unknown>,
        lineage: { originalTask: lineage.getOriginalTask(), entries: lineage.getEntries() },
      });

      // Simulate compaction replacing history and advancing lineage
      conv.replaceMessagesForLLM([{ role: 'user', content: '[compacted summary]' }]);
      lineage.addCompactionEntry('manual compact #2');
      expect(conv.getMessagesForLLM().length).toBe(1);
      expect(lineage.getCompactionCount()).toBe(2);

      // Simulate process restart by resetting memory and re-attaching snapshot dir
      resetCompactionSnapshotsForTests();
      configureCompactionSnapshotDir(dir);

      const listed = listCompactionSnapshots('sess-rollback-1');
      expect(listed.length).toBe(1);
      const found = getCompactionSnapshot('latest', 'sess-rollback-1');
      expect(found?.snapshotId).toBe(snap.snapshotId);
      expect(getCompactionSnapshot('#1', 'sess-rollback-1')?.snapshotId).toBe(snap.snapshotId);

      // Restore conversation + lineage
      conv.fromJSON(found!.before as Parameters<ConversationManager['fromJSON']>[0]);
      lineage.restoreState(found!.lineage!.originalTask, found!.lineage!.entries);
      expect(conv.getMessagesForLLM().length).toBe(2);
      expect(conv.getLastUserMessage()).toBe('Build the release checklist');
      expect(lineage.getCompactionCount()).toBe(1);

      expect(deleteSessionCompactionSnapshots('sess-rollback-1')).toBe(1);
      expect(listCompactionSnapshots('sess-rollback-1').length).toBe(0);
    } finally {
      resetCompactionSnapshotsForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('duplicate Agent schedule tools are nestedOnly (hidden from model list, registered for nested dispatch)', () => {
    const registry = new ToolRegistry();
    const fakeShellPaths = { workingDirectory: '/tmp', homeDirectory: '/tmp' } as never;
    const fakeSettings = { get: () => undefined } as never;
    const fakeArtifacts = {} as never;

    registerAgentAutonomyScheduleTool(registry, fakeShellPaths, fakeSettings);
    registerAgentReminderScheduleTool(registry, fakeShellPaths, fakeSettings, fakeArtifacts);
    registerAgentScheduleEditTool(registry, fakeShellPaths, fakeSettings);
    registerAgentScheduleTool(registry, fakeShellPaths, fakeSettings);

    // Registered in registry for nested execution / compatibility
    expect(registry.has('schedule')).toBe(true);
    expect(registry.has('agent_autonomy_schedule')).toBe(true);
    expect(registry.has('agent_reminder_schedule')).toBe(true);
    expect(registry.has('agent_schedule_edit')).toBe(true);

    // Offered to the model: only unified `schedule`, none of the 3 nested schedule helpers
    const modelToolNames = registry.getModelToolDefinitions().map((d) => d.name);
    expect(modelToolNames).toContain('schedule');
    expect(modelToolNames).not.toContain('agent_autonomy_schedule');
    expect(modelToolNames).not.toContain('agent_reminder_schedule');
    expect(modelToolNames).not.toContain('agent_schedule_edit');
  });

  test('payment veto window supports Hold for approval while preserving approval vs veto silence invariants', () => {
    // Load-bearing owner rulings remain intact
    expect(APPROVAL_GATE.silenceMeans).toBe('denied');
    expect(VETO_WINDOW.silenceMeans).toBe('proceeds');

    // Hold pauses the countdown into explicit-approval state (where silence denies)
    expect(advanceVeto('open', { kind: 'hold', channel: 'owner-inbox' })).toBe('held-reply-not-understood');
    expect(inboxAnswer('veto', 'hold')).toBe('hold');
    expect(inboxAnswer('veto', 'pause')).toBe('hold');

    const item = purchaseInboxItem('veto', 'Buying USB-C cable for $14.99', Date.now() + 600_000, 'purch-1');
    expect(item.options).toEqual(['go', 'hold', 'stop']);

    const presented = presentInboxAsk(
      {
        id: 'item-1',
        kind: 'purchase',
        title: item.title,
        detail: item.detail ?? '',
        options: item.options ?? [],
        status: 'open',
        createdAt: Date.now(),
        expiresAt: item.expiresAt,
        metadata: item.metadata,
      },
      {
        modeInForce: {
          inForce: 'ask',
          chosen: 'ask',
          asksBefore: 'purchases',
          sentence: 'Ask before purchases.',
        } as never,
      },
    );
    expect(presented.choices.map((c) => c.value)).toEqual(['go', 'hold', 'stop']);
    expect(presented.choices.find((c) => c.value === 'hold')?.label).toBe('Hold for approval');
  });
});
