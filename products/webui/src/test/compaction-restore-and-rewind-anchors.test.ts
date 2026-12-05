// Proves: WebUI compaction receipt parsing preserves pre-compaction restore snapshotId and fallback diagnostics across flat and enveloped SSE frames, keeps COMPACTION_HANDOFF_HEADER byte-identical to the engine contract, and derives newest-first deduplicated rewind turn anchors.
// Red when: snapshotId is dropped or left untrimmed, non-finite numbers poison receipt telemetry, COMPACTION_HANDOFF_HEADER drifts from platform/core, or rewind anchors drop/reorder turns.

import { describe, expect, test } from 'bun:test';
import { COMPACTION_HANDOFF_HEADER as ENGINE_COMPACTION_HANDOFF_HEADER } from '@goodvibes/engine/platform/platform/core';
import {
  COMPACTION_HANDOFF_HEADER,
  checkUsagePct,
  isCompactionHandoffMessage,
  parseCompactionCheck,
  parseCompactionReceipt,
} from '../lib/compaction.ts';
import { turnAnchorsFromMessages } from '../lib/rewind.ts';

describe('WebUI compaction restore contract and rewind turn anchors', () => {
  test('COMPACTION_HANDOFF_HEADER matches engine contract byte-for-byte and parseCompactionReceipt preserves restore snapshotId & sanitizes malformed fields', () => {
    expect(COMPACTION_HANDOFF_HEADER).toBe(ENGINE_COMPACTION_HANDOFF_HEADER);
    expect(isCompactionHandoffMessage(`${COMPACTION_HANDOFF_HEADER}\n\nSummary body`)).toBe(true);
    expect(isCompactionHandoffMessage('Normal user message')).toBe(false);

    // Enveloped SSE frame with inner payload + snapshotId + strategy fallback
    const receipt = parseCompactionReceipt(
      {
        sessionId: 'outer-session',
        payload: {
          type: 'COMPACTION_RECEIPT',
          sessionId: 'sess-real',
          trigger: 'manual',
          strategy: 'structured',
          requestedStrategy: 'distiller',
          strategyFallbackReason: 'quality below floor',
          tokensBefore: 120_000,
          tokensAfter: Number.NaN,
          messagesBefore: 48,
          messagesAfter: 6,
          qualityScore: 0.91,
          qualityGrade: 'A',
          lowQuality: false,
          instructionsReinjected: true,
          validationPassed: true,
          outcome: 'applied',
          snapshotId: '  snap-restore-42  ',
        },
      },
      1_700_000_000_000,
    );
    expect(receipt).not.toBeNull();
    expect(receipt?.sessionId).toBe('sess-real');
    expect(receipt?.trigger).toBe('manual');
    expect(receipt?.requestedStrategy).toBe('distiller');
    expect(receipt?.strategyFallbackReason).toBe('quality below floor');
    expect(receipt?.tokensBefore).toBe(120_000);
    expect(receipt?.tokensAfter).toBe(0); // NaN sanitized to finite 0
    expect(receipt?.snapshotId).toBe('snap-restore-42');

    // Blank snapshotId is omitted; unknown outcome fails closed to 'failed'; missing sessionId returns null
    const blankSnap = parseCompactionReceipt({
      type: 'COMPACTION_RECEIPT',
      sessionId: 'sess-2',
      outcome: 'bogus-outcome',
      snapshotId: '   ',
    }, 10);
    expect(blankSnap?.snapshotId).toBeUndefined();
    expect(blankSnap?.outcome).toBe('failed');
    expect(parseCompactionReceipt({ type: 'COMPACTION_RECEIPT' }, 10)).toBeNull();

    // COMPACTION_CHECK usage percentage refuses zero/negative threshold denominators
    const check = parseCompactionCheck({ type: 'COMPACTION_CHECK', sessionId: 'sess-2', tokenCount: 75_000, threshold: 100_000 }, 20);
    expect(check).not.toBeNull();
    expect(checkUsagePct(check!)).toBe(75);
    expect(checkUsagePct({ tokenCount: 50_000, threshold: 0 })).toBeNull();
  });

  test('turnAnchorsFromMessages returns newest-first deduplicated turn anchors and skips unanchored messages', () => {
    const anchors = turnAnchorsFromMessages(
      [
        { body: 'system notice with no turnId' },
        { turnId: 't1', body: '' },
        { turnId: 't1', content: 'First   turn\nlabel' },
        { turnId: 't1', content: 'Assistant follow-up in same turn should not overwrite label' },
        { turn_id: 't2', text: 'Second turn via snake_case turn_id' },
        { turnId: 't3', message: 'Third turn latest' },
      ],
      2,
    );
    expect(anchors).toEqual([
      { turnId: 't3', label: 'Third turn latest' },
      { turnId: 't2', label: 'Second turn via snake_case turn_id' },
    ]);
  });
});
