/**
 * Compaction history text builder.
 *
 * Renders past compaction events sourced from the platform's compaction event
 * log (`getCompactionEvents()`) together with pre-compaction snapshot ids from
 * `listCompactionSnapshots()` so users can inspect what compaction removed and
 * roll back from the command palette or Sessions place.
 */

import { getCompactionEvents, listCompactionSnapshots } from '@goodvibes/engine/platform/platform/core';
import { getCompactionQualityScore } from './compaction-quality.ts';
import type { CompactionEvent } from '@goodvibes/engine/platform/platform/core';
import type { CompactionQualityScore } from './compaction-quality.ts';

// ─── formatCompactionEvent ────────────────────────────────────────────────────

/**
 * Exported for direct unit testing (), the grade suffix is a pure
 * function of the event and an optional score, independent of whichever
 * runtime lookup (getCompactionQualityScore) supplies that score.
 */
export function formatCompactionEvent(
  ev: CompactionEvent,
  n: number,
  qualityScore?: CompactionQualityScore | null,
): string {
  const date = new Date(ev.timestamp);
  const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const savings = Math.max(0, ev.tokensBeforeEstimate - ev.tokensAfterEstimate);
  const savingsPct = ev.tokensBeforeEstimate > 0
    ? Math.round((savings / ev.tokensBeforeEstimate) * 100)
    : 0;
  const trigger = ev.trigger === 'auto' ? 'auto' : 'manual';
  // Honest omission: no score means none was computed for this event (e.g. it
  // pre-dates this feature, or ran through the small-window path, which has
  // no CompactionEvent to key a score by), never fabricate a grade.
  const qualityStr = qualityScore ? `  quality=${qualityScore.grade} (${qualityScore.score.toFixed(2)})` : '';
  const snapStr = ev.snapshotId ? `  [${ev.snapshotId}]` : '';
  return (
    `#${n} ${timeStr} [${trigger}]  ` +
    `${ev.messagesBeforeCompaction}→${ev.messagesAfterCompaction} msgs  ` +
    `~${fmtN(ev.tokensBeforeEstimate)}→~${fmtN(ev.tokensAfterEstimate)} tok  ` +
    `saved ${savingsPct}%${qualityStr}${snapStr}`
  );
}

function fmtN(n: number): string {
  return n.toLocaleString();
}

/**
 * Build a plain-text compaction history summary suitable for ctx.print().
 */
export function buildCompactionHistoryText(sessionId?: string, paletteKey?: string): string {
  const key = paletteKey?.trim() || 'Ctrl+P';
  const allEvents = getCompactionEvents();
  const events = sessionId ? allEvents.filter((ev) => !ev.sessionId || ev.sessionId === sessionId) : allEvents;
  const snapshots = listCompactionSnapshots(sessionId);

  if (events.length === 0 && snapshots.length === 0) {
    return '[Context] No compactions recorded this session.';
  }

  if (events.length === 0 && snapshots.length > 0) {
    const lines: string[] = [
      `[Context] Persisted pre-compaction snapshots (${snapshots.length} available, most recent first):`,
    ];
    const ordered = [...snapshots].reverse();
    for (let i = 0; i < ordered.length; i++) {
      const snap = ordered[i]!;
      const ev: CompactionEvent = {
        timestamp: snap.timestamp,
        messagesBeforeCompaction: snap.messagesBefore,
        messagesAfterCompaction: snap.messagesAfter,
        tokensBeforeEstimate: snap.tokensBeforeEstimate,
        tokensAfterEstimate: snap.tokensAfterEstimate,
        modelId: '',
        trigger: snap.trigger,
        sessionId: snap.sessionId,
        snapshotId: snap.snapshotId,
      };
      lines.push('  ' + formatCompactionEvent(ev, ordered.length - i, null));
    }
    lines.push(`  Restore from the command palette (${key} → Restore conversation before a compaction) or This conversation → Controls.`);
    return lines.join('\n');
  }

  const lines: string[] = [
    `[Context] Compaction history (${events.length} total, most recent first):`,
  ];
  const ordered = [...events].reverse();
  let hasSnapshot = false;
  for (let i = 0; i < ordered.length; i++) {
    const ev = ordered[i]!;
    if (ev.snapshotId) hasSnapshot = true;
    lines.push('  ' + formatCompactionEvent(ev, ordered.length - i, getCompactionQualityScore(ev.timestamp)));
  }
  if (hasSnapshot || snapshots.length > 0) {
    lines.push(`  Restore from the command palette (${key} → Restore conversation before a compaction) or This conversation → Controls.`);
  }
  return lines.join('\n');
}
