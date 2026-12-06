/**
 * compaction-restore-card.ts
 *
 * Shared inline Compaction Restore Card formatter for both terminal products
 * (TUI and Agent).
 *
 * When auto-compaction or manual `/compact` commits a compacted conversation,
 * this module renders a structured `[Compaction]` block showing:
 *  - messages summarized and tokens freed (absolute + percentage),
 *  - strategy / quality / standing-instruction / section audit lines, and
 *  - an explicit inline restore action card naming the exact snapshot id
 *    (when available) and the command palette / This conversation → Controls restore path
 *    so users can discover and undo compaction inline.
 *
 * The `[Compaction]` prefix is in `FORCE_CONVERSATION_PREFIXES`, so the
 * system-message router always surfaces the card inline in the conversation.
 */
import {
  getCompactionEvents,
  listCompactionSnapshots,
  type CompactionEvent,
} from '@goodvibes/engine/platform/platform/core';

export interface CompactionRestoreCardInput {
  readonly trigger: 'auto' | 'manual';
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly strategy?: string | undefined;
  readonly qualityScore?: number | undefined;
  readonly qualityGrade?: string | undefined;
  readonly lowQuality?: boolean | undefined;
  readonly instructionsReinjected?: boolean | undefined;
  readonly validationPassed?: boolean | undefined;
  readonly sectionsIncluded?: readonly string[] | undefined;
  readonly requestedStrategy?: string | undefined;
  readonly strategyFallbackReason?: string | undefined;
  readonly outcome?: 'applied' | 'kept-original' | 'failed' | undefined;
  readonly detail?: string | undefined;
  readonly snapshotId?: string | undefined;
  readonly pinnedMemoryCount?: number | undefined;
  readonly paletteKey?: string | undefined;
}

function fmtN(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString();
}

function describeOutcome(outcome: NonNullable<CompactionRestoreCardInput['outcome']>): string {
  switch (outcome) {
    case 'applied':
      return 'applied: compacted context committed';
    case 'kept-original':
      return 'kept original: quality guard rejected the summary, conversation retained';
    case 'failed':
      return 'failed: compaction did not produce a usable result';
    default:
      return outcome;
  }
}

/**
 * Build the inline restore action box lines shown beneath a committed compaction.
 * Keeps the restore affordance consistent across auto-compaction receipts and
 * manual `/compact` notices.
 */
export function buildCompactionRestoreHintLines(snapshotId?: string, indent = '  ', paletteKey?: string): string[] {
  const key = paletteKey?.trim() || 'Ctrl+P';
  const snapshotLine = snapshotId?.trim()
    ? `Snapshot: ${snapshotId.trim()} (pre-compaction state saved)`
    : 'Pre-compaction snapshot saved for rollback';
  return [
    `${indent}┌─ Restore pre-compaction context ─────────────────────────────`,
    `${indent}│ ${snapshotLine}`,
    `${indent}│ Restore:   ${key} → Restore conversation before a compaction`,
    `${indent}│ History:   This conversation → Controls (${key} → See what compaction removed)`,
    `${indent}└──────────────────────────────────────────────────────────────`,
  ];
}

/**
 * Build the structured multi-line `[Compaction]` card for the conversation stream.
 * Includes token/message savings, audit metadata, and (when applied) the inline
 * Compaction Restore Card action block.
 */
export function buildCompactionRestoreCard(input: CompactionRestoreCardInput): string {
  const outcome = input.outcome ?? 'applied';
  const triggerWord = input.trigger === 'auto' ? 'automatic' : 'manual';
  const savings = Math.max(0, input.tokensBefore - input.tokensAfter);
  const savingsPct = input.tokensBefore > 0
    ? Math.round((savings / input.tokensBefore) * 100)
    : 0;
  const summarized = Math.max(0, input.messagesBefore - input.messagesAfter);

  const lines: string[] = [];
  lines.push(`[Compaction] Receipt: ${triggerWord} compaction, outcome: ${describeOutcome(outcome)}`);

  if (outcome === 'applied') {
    const summarizedClause = summarized > 0 ? ` (${summarized} summarized)` : '';
    lines.push(
      `  ${input.messagesBefore} → ${input.messagesAfter} messages${summarizedClause}, ` +
      `~${fmtN(input.tokensBefore)} → ~${fmtN(input.tokensAfter)} tokens ` +
      `(saved ~${fmtN(savings)}, ${savingsPct}%).`,
    );
  } else {
    lines.push(`  Context retained at ~${fmtN(input.tokensBefore)} tokens across ${input.messagesBefore} messages.`);
  }

  if (typeof input.pinnedMemoryCount === 'number' && input.pinnedMemoryCount > 0) {
    lines.push(`  ${input.pinnedMemoryCount} pinned memor${input.pinnedMemoryCount === 1 ? 'y' : 'ies'} preserved.`);
  }

  if (input.strategy !== undefined || input.qualityGrade !== undefined) {
    const grade = input.qualityGrade ?? '';
    const gradeStr = grade ? `${grade} ` : '';
    const qualitySuffix = input.lowQuality ? ' (below the quality bar)' : '';
    const strategy = input.strategy || 'unknown';
    if (grade === '') {
      lines.push(`  Strategy: ${strategy}; no quality score for this compaction.`);
    } else {
      const score = typeof input.qualityScore === 'number' ? Math.round(input.qualityScore) : 0;
      lines.push(`  Quality: ${gradeStr}${score}/100${qualitySuffix} · strategy: ${strategy}.`);
    }
  }

  if (input.requestedStrategy && input.requestedStrategy !== input.strategy) {
    const reasonSuffix = input.strategyFallbackReason ? `: ${input.strategyFallbackReason}` : '';
    lines.push(`  Requested strategy "${input.requestedStrategy}" fell back to "${input.strategy ?? 'structured'}"${reasonSuffix}.`);
  }

  if (input.instructionsReinjected !== undefined || input.validationPassed !== undefined) {
    const reinjected = input.instructionsReinjected ? 'standing instructions re-injected' : 'no standing instructions to re-inject';
    const validated = input.validationPassed ? 'validation passed' : 'validation did NOT pass';
    lines.push(`  ${reinjected}; ${validated}.`);
  }

  if (outcome === 'applied' && input.sectionsIncluded !== undefined) {
    const sections = input.sectionsIncluded.map((s) => s.trim()).filter((s) => s.length > 0);
    const sectionsText = sections.length > 0 ? sections.join(', ') : 'none recorded';
    lines.push(`  Sections included: ${sectionsText}.`);
  }

  if (input.detail && input.detail.trim().length > 0) {
    lines.push(`  ${input.detail.trim()}`);
  }

  if (outcome === 'applied') {
    lines.push(...buildCompactionRestoreHintLines(input.snapshotId, '  ', input.paletteKey));
  }

  return lines.join('\n');
}

/**
 * Shared plain-text compaction history summary for This conversation → Controls / compaction history views
 * (used directly by Agent; TUI enriches with its out-of-band quality cache).
 */
export function buildSharedCompactionHistoryText(sessionId?: string, paletteKey?: string): string {
  const key = paletteKey?.trim() || 'Ctrl+P';
  const allEvents = getCompactionEvents();
  const events = sessionId ? allEvents.filter((ev) => !ev.sessionId || ev.sessionId === sessionId) : allEvents;
  const snapshots = listCompactionSnapshots(sessionId);

  if (events.length === 0 && snapshots.length === 0) {
    return '[Context] No compactions recorded this session.';
  }

  const formatRow = (ev: CompactionEvent, n: number): string => {
    const date = new Date(ev.timestamp);
    const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const savings = Math.max(0, ev.tokensBeforeEstimate - ev.tokensAfterEstimate);
    const savingsPct = ev.tokensBeforeEstimate > 0 ? Math.round((savings / ev.tokensBeforeEstimate) * 100) : 0;
    const trigger = ev.trigger === 'auto' ? 'auto' : 'manual';
    const snapStr = ev.snapshotId ? `  [${ev.snapshotId}]` : '';
    return (
      `#${n} ${timeStr} [${trigger}]  ` +
      `${ev.messagesBeforeCompaction}→${ev.messagesAfterCompaction} msgs  ` +
      `~${fmtN(ev.tokensBeforeEstimate)}→~${fmtN(ev.tokensAfterEstimate)} tok  ` +
      `saved ${savingsPct}%${snapStr}`
    );
  };

  if (events.length === 0 && snapshots.length > 0) {
    const lines: string[] = [
      `[Context] Persisted pre-compaction snapshots (${snapshots.length} available, most recent first):`,
    ];
    const ordered = [...snapshots].reverse();
    for (let i = 0; i < ordered.length; i++) {
      const snap = ordered[i]!;
      lines.push('  ' + formatRow({
        timestamp: snap.timestamp,
        messagesBeforeCompaction: snap.messagesBefore,
        messagesAfterCompaction: snap.messagesAfter,
        tokensBeforeEstimate: snap.tokensBeforeEstimate,
        tokensAfterEstimate: snap.tokensAfterEstimate,
        modelId: '',
        trigger: snap.trigger,
        sessionId: snap.sessionId,
        snapshotId: snap.snapshotId,
      }, ordered.length - i));
    }
    lines.push(`  Restore from the command palette (${key} → Restore conversation before a compaction) or This conversation → Controls.`);
    return lines.join('\n');
  }

  const lines: string[] = [
    `[Context] Compaction history (${events.length} total, most recent first):`,
  ];
  const ordered = [...events].reverse();
  for (let i = 0; i < ordered.length; i++) {
    lines.push('  ' + formatRow(ordered[i]!, ordered.length - i));
  }
  if (ordered.some((ev) => Boolean(ev.snapshotId)) || snapshots.length > 0) {
    lines.push(`  Restore from the command palette (${key} → Restore conversation before a compaction) or This conversation → Controls.`);
  }
  return lines.join('\n');
}
