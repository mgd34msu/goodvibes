/**
 * Post-compaction receipt rendering.
 *
 * The platform emits a mandatory COMPACTION_RECEIPT event after every automatic (and
 * the manual) compaction path, so a compaction is never silent. This module
 * turns that receipt into a distinct, multi-line `[Compaction]` block for the
 * transcript. It is a pure formatter, no state, no I/O, so it is unit-testable
 * and the wiring layer only has to route the returned string.
 *
 * Why a visible receipt: automatic behavior (the orchestrator's post-turn
 * auto-compaction) previously ran without any transcript trace. The receipt
 * makes the audit trail visible: what was compacted, the quality the guard
 * computed, whether the standing-instruction chain was re-injected, and the
 * outcome, applied, kept-original (quality guard rejected it), or failed.
 *
 * The `[Compaction]` prefix is one of the FORCE_CONVERSATION_PREFIXES the
 * system-message router always surfaces inline (see system-message-router.ts),
 * so the receipt cannot be routed away from the transcript and vanish.
 */

import { buildCompactionRestoreCard } from '@goodvibes/engine/terminal-shell/compaction-restore-card';

/** The shape of the platform's COMPACTION_RECEIPT event payload we render from. */
export interface CompactionReceiptInput {
  readonly trigger: 'auto' | 'manual';
  readonly strategy: string;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly qualityScore: number;
  readonly qualityGrade: string;
  readonly lowQuality: boolean;
  readonly instructionsReinjected: boolean;
  readonly validationPassed: boolean;
  /**
   * IDs of the sections the compactor actually carried into the compacted
   * output. Rendered plainly so the receipt says which parts of context
   * survived; an empty list is narrated as "none recorded" rather than hidden.
   */
  readonly sectionsIncluded: readonly string[];
  readonly outcome: 'applied' | 'kept-original' | 'failed';
  readonly detail?: string | undefined;
  /**
   * The strategy the caller REQUESTED (from `behavior.compactionStrategy`),
   * present only when it differs from `strategy`, i.e. a distiller→structured
   * fallback happened. `strategy` always names what actually ran.
   */
  readonly requestedStrategy?: string | undefined;
  /** Why the requested strategy fell back to `strategy`. Present only alongside requestedStrategy. */
  readonly strategyFallbackReason?: string | undefined;
  /** Pre-compaction snapshot id that can restore the conversation before this compaction. */
  readonly snapshotId?: string | undefined;
}

/**
 * Build the distinct multi-line receipt block with an inline Compaction Restore
 * Card when compaction was applied. Lines after the header are indented two
 * spaces so the transcript renders them as one grouped block under the
 * `[Compaction] Receipt` heading.
 */
export function buildCompactionReceiptBlock(receipt: CompactionReceiptInput): string {
  return buildCompactionRestoreCard(receipt);
}
