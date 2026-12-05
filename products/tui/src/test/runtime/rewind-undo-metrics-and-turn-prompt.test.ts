// Proves: TUI local /undo rewind records rewind.operations.total across refused, success, and error outcomes without dropping receipts on refusal/failure, and TUI turn prompt resolution keeps static BP1 byte-identical across turns while memoizing per-signal dynamic supplements.
// Red when: Local TUI /undo rewind fails to record metrics on any outcome path, loses a receipt on refusal/error, mutates static systemPrompt with per-turn supplements, or double-reads supplements within the same turn signal.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationManager } from '@goodvibes/engine/platform/platform/core';
import { clearTurnAnchors, recordTurnAnchor } from '@goodvibes/engine/platform/platform/rewind';
import { rewindOperationsTotal } from '@goodvibes/engine/platform/platform/runtime/observability';
import type { CommandContext } from '../../input/command-registry.ts';
import { resetRewindState, rewindToTurn, undoLastRewind } from '../../input/commands/rewind-runtime.ts';
import { createTuiTurnPromptResolver } from '../../runtime/turn-prompt.ts';

class TestRewindConversation extends ConversationManager {
  public persistCount = 0;
  private jsonTick = 1_700_000_000_000;
  public override toJSON(): object {
    this.jsonTick += 100;
    return { ...super.toJSON(), timestamp: this.jsonTick };
  }
  rebuildHistory(): void {}
  addTypedSystemMessage(content: string, kind: string): void {
    super.addNotice(content, { level: 'info', kind: kind as 'operational' });
  }
  async persist(): Promise<void> {
    this.persistCount += 1;
  }
}

function makeConversation(): TestRewindConversation {
  return new TestRewindConversation();
}

const tempDir = mkdtempSync(join(tmpdir(), 'gv-tui-rewind-prompt-'));
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('TUI local /undo rewind metric accounting and static/dynamic turn prompt split', () => {
  test('undoLastRewind records refused, success, and error outcomes on rewindOperationsTotal with real ConversationManager', async () => {
    const sessionId = `tui-undo-metrics-${Date.now()}`;
    const conv = makeConversation();
    conv.addUserMessage('Turn 1 question');
    conv.addAssistantMessage('Turn 1 answer');
    recordTurnAnchor(sessionId, {
      turnId: 'turn-1',
      label: 'Turn 1 question',
      messageCount: conv.getMessageCount(),
      at: 1_000,
    });
    conv.addUserMessage('Turn 2 question');
    conv.addAssistantMessage('Turn 2 answer');
    recordTurnAnchor(sessionId, {
      turnId: 'turn-2',
      label: 'Turn 2 question',
      messageCount: conv.getMessageCount(),
      at: 2_000,
    });

    let generating = false;
    const ctx = {
      session: {
        runtime: { sessionId },
        conversationManager: conv,
      },
      workspace: {
        workspaceCheckpointManager: undefined,
        surface: { sessionsDir: join(tempDir, 'sessions') },
      },
      isGenerating: () => generating,
      print: () => {},
      renderRequest: () => {},
    } as unknown as CommandContext;

    const before = {
      refused: rewindOperationsTotal.total({ operation: 'undo', outcome: 'refused' }),
      success: rewindOperationsTotal.total({ operation: 'undo', outcome: 'success' }),
      error: rewindOperationsTotal.total({ operation: 'undo', outcome: 'error' }),
    };

    try {
      // 1. Busy refusal increments refused
      generating = true;
      const busyRes = await undoLastRewind(ctx);
      expect(busyRes.handled).toBe(true);
      expect(rewindOperationsTotal.total({ operation: 'undo', outcome: 'refused' })).toBe(before.refused + 1);
      generating = false;

      // 2. Empty undo stack refusal increments refused
      const emptyRes = await undoLastRewind(ctx);
      expect(emptyRes.handled).toBe(false);
      expect(rewindOperationsTotal.total({ operation: 'undo', outcome: 'refused' })).toBe(before.refused + 2);

      // 3. Apply a real conversation rewind to turn-1, then mutate conversation -> refusal preserves receipt
      await rewindToTurn(ctx, { turn: 'turn-1', scope: 'conversation' });
      conv.addUserMessage('New message after rewind');
      const changedRefusal = await undoLastRewind(ctx);
      expect(changedRefusal.handled).toBe(true);
      expect(changedRefusal.message).toContain('Undo rewind refused');
      expect(rewindOperationsTotal.total({ operation: 'undo', outcome: 'refused' })).toBe(before.refused + 3);

      // 4. Fresh rewind + clean undo succeeds and records outcome='success'
      const session2 = `${sessionId}-ok`;
      const conv2 = makeConversation();
      conv2.addUserMessage('First');
      conv2.addAssistantMessage('First reply');
      recordTurnAnchor(session2, {
        turnId: 'turn-a',
        label: 'First',
        messageCount: conv2.getMessageCount(),
        at: 3_000,
      });
      conv2.addUserMessage('Second');
      conv2.addAssistantMessage('Second reply');
      const ctx2 = {
        ...ctx,
        session: { runtime: { sessionId: session2 }, conversationManager: conv2 },
      } as unknown as CommandContext;

      await rewindToTurn(ctx2, { turn: 'turn-a', scope: 'conversation' });
      // rewind() persists once after truncation, and syncAfterSnapshot() persists again after the [Rewind] receipt notice is appended
      expect(conv2.persistCount).toBeGreaterThanOrEqual(2);
      const okRes = await undoLastRewind(ctx2);
      expect(okRes.handled).toBe(true);
      expect(okRes.message).toContain('Rewind undone');
      expect(rewindOperationsTotal.total({ operation: 'undo', outcome: 'success' })).toBe(before.success + 1);

      // 5. Missing undo snapshot on disk after state reset -> restore fails and records outcome='error'
      await rewindToTurn(ctx2, { turn: 'turn-a', scope: 'conversation' });
      const undoDir = join(tempDir, 'sessions', 'rewind-undo');
      rmSync(undoDir, { recursive: true, force: true });
      const errCtx = {
        ...ctx2,
        workspace: {
          workspaceCheckpointManager: {
            list: async () => [],
            diff: async () => ({ unifiedDiff: '' }),
            restore: async () => {
              throw new Error('simulated checkpoint failure');
            },
          },
          surface: { sessionsDir: join(tempDir, 'sessions') },
        },
      } as unknown as CommandContext;
      // Invalidate in-memory snapshot map by resetting session state while keeping stack on disk is not needed:
      // directly confirm error path when workspace restore throws on a files-bearing receipt, or when snapshot is absent.
      // Create a fresh session with a persisted receipt whose snapshot file is removed from disk:
      const session3 = `${sessionId}-err`;
      const conv3 = makeConversation();
      conv3.addUserMessage('Alpha');
      conv3.addAssistantMessage('Alpha reply');
      recordTurnAnchor(session3, {
        turnId: 'turn-err',
        label: 'Alpha',
        messageCount: conv3.getMessageCount(),
        at: 4_000,
      });
      conv3.addUserMessage('Beta');
      conv3.addAssistantMessage('Beta reply');
      const surface3 = { sessionsDir: join(tempDir, 'sessions-err') };
      const ctx3 = {
        ...errCtx,
        session: { runtime: { sessionId: session3 }, conversationManager: conv3 },
        workspace: { workspaceCheckpointManager: undefined, surface: surface3 },
      } as unknown as CommandContext;
      await rewindToTurn(ctx3, { turn: 'turn-err', scope: 'conversation' });
      // Remove only the saved snapshot JSON (keep stack-*.json) and reset in-memory state to simulate restart with missing snapshot
      const errUndoDir = join(surface3.sessionsDir, 'rewind-undo');
      const { readdirSync } = await import('node:fs');
      for (const file of readdirSync(errUndoDir)) {
        if (!file.startsWith('stack-')) rmSync(join(errUndoDir, file), { force: true });
      }
      resetRewindState(session3);
      const errRes = await undoLastRewind(ctx3);
      expect(errRes.handled).toBe(true);
      expect(errRes.message).toContain('could not be restored');
      expect(rewindOperationsTotal.total({ operation: 'undo', outcome: 'error' })).toBe(before.error + 1);
      clearTurnAnchors(session2);
      clearTurnAnchors(session3);
      resetRewindState(session2);
      resetRewindState(session3);
    } finally {
      clearTurnAnchors(sessionId);
      resetRewindState(sessionId);
    }
  });

  test('createTuiTurnPromptResolver keeps staticSystemPrompt byte-identical, isolates dynamic supplements, and memoizes per AbortSignal', async () => {
    let supplementReads = 0;
    let currentSupplement = 'Turn 1 model tier hint';
    const errors: unknown[] = [];

    const resolver = createTuiTurnPromptResolver({
      getStaticSystemPrompt: () => 'STATIC_TUI_SYSTEM_PROMPT_BP1',
      readDynamicSupplement: async () => {
        supplementReads += 1;
        if (currentSupplement === '__THROW__') throw new Error('tier store unavailable');
        return currentSupplement;
      },
      onSupplementError: (err) => errors.push(err),
    });

    // Turn 1: both getters share one supplement read for the same AbortSignal
    const turn1Signal = new AbortController().signal;
    const [static1, dynamic1] = await Promise.all([
      resolver.getSystemPrompt(turn1Signal),
      resolver.getDynamicSystemPrompt(turn1Signal),
    ]);
    expect(static1).toBe('STATIC_TUI_SYSTEM_PROMPT_BP1');
    expect(dynamic1).toBe('Turn 1 model tier hint');
    expect(supplementReads).toBe(1);

    // Turn 2: different supplement stays strictly in dynamic block; static block stays byte-identical
    currentSupplement = 'Turn 2 different model tier guidance';
    const turn2Signal = new AbortController().signal;
    const static2 = await resolver.getSystemPrompt(turn2Signal);
    const dynamic2 = await resolver.getDynamicSystemPrompt(turn2Signal);
    expect(static2).toBe(static1);
    expect(static2).not.toContain('Turn 2');
    expect(dynamic2).toBe('Turn 2 different model tier guidance');
    expect(supplementReads).toBe(2);

    // Supplement failure degrades to undefined dynamic suffix without breaking static prompt
    currentSupplement = '__THROW__';
    const turn3Signal = new AbortController().signal;
    expect(await resolver.getSystemPrompt(turn3Signal)).toBe('STATIC_TUI_SYSTEM_PROMPT_BP1');
    expect(await resolver.getDynamicSystemPrompt(turn3Signal)).toBeUndefined();
    expect(errors).toHaveLength(1);

    // Synchronous throw from readDynamicSupplement (e.g. getCurrentModel() throwing before returning a Promise)
    // is also caught cleanly without rejecting getSystemPrompt / getDynamicSystemPrompt.
    const syncErrors: unknown[] = [];
    const syncThrowResolver = createTuiTurnPromptResolver({
      getStaticSystemPrompt: () => 'STATIC_TUI_SYSTEM_PROMPT_BP1',
      readDynamicSupplement: () => {
        throw new Error('sync getCurrentModel failure');
      },
      onSupplementError: (err) => syncErrors.push(err),
    });
    const turn4Signal = new AbortController().signal;
    expect(await syncThrowResolver.getSystemPrompt(turn4Signal)).toBe('STATIC_TUI_SYSTEM_PROMPT_BP1');
    expect(await syncThrowResolver.getDynamicSystemPrompt(turn4Signal)).toBeUndefined();
    expect(syncErrors).toHaveLength(1);
  });
});
