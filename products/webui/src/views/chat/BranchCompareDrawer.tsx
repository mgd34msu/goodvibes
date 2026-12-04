/**
 * BranchCompareDrawer — read-only version comparison and explicit branch switch
 * drawer for edited/regenerated conversation turns in WebUI Chat.
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { GitBranch, X } from 'lucide-react';
import type { ChatMessage } from './types';
import { bestId, messageText, messageTone } from './message-utils';
import { Button } from '../../components/ui/Button';
import { IconButton } from '../../components/ui/IconButton';

export interface DiffLine {
  readonly kind: 'same' | 'added' | 'removed';
  readonly text: string;
}

export interface LineDiffResult {
  readonly lines: readonly DiffLine[];
  /** True when the LCS DP cell budget was exceeded and a simplified remove-then-add block was used. */
  readonly simplified: boolean;
}

export const MAX_DIFF_DP_CELLS = 400_000;
export const DEFAULT_VISIBLE_DIFF_ROWS = 800;

/**
 * Line-by-line LCS diff between a previous version and the active version,
 * returning both the aligned lines and whether the bounded DP fallback was used.
 */
export function computeLineDiffDetailed(previousText: string, currentText: string): LineDiffResult {
  const prevLines = previousText === '' ? [] : previousText.split('\n');
  const currLines = currentText === '' ? [] : currentText.split('\n');

  // Trim shared prefix and suffix to keep the DP table small and crisp.
  let prefix = 0;
  while (prefix < prevLines.length && prefix < currLines.length && prevLines[prefix] === currLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < prevLines.length - prefix
    && suffix < currLines.length - prefix
    && prevLines[prevLines.length - 1 - suffix] === currLines[currLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const a = prevLines.slice(prefix, prevLines.length - suffix);
  const b = currLines.slice(prefix, currLines.length - suffix);
  const m = a.length;
  const n = b.length;

  const out: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) out.push({ kind: 'same', text: prevLines[i]! });

  let simplified = false;
  // Guard extreme transcripts (> 400k DP cells) with a clean remove-then-add block.
  if (m * n > MAX_DIFF_DP_CELLS) {
    simplified = true;
    for (const line of a) out.push({ kind: 'removed', text: line });
    for (const line of b) out.push({ kind: 'added', text: line });
  } else if (m > 0 || n > 0) {
    const width = n + 1;
    const dp = new Uint32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i--) {
      const row = i * width;
      const nextRow = (i + 1) * width;
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[row + j] = dp[nextRow + j + 1]! + 1;
        } else {
          const down = dp[nextRow + j]!;
          const right = dp[row + j + 1]!;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        out.push({ kind: 'same', text: a[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        out.push({ kind: 'removed', text: a[i]! });
        i++;
      } else {
        out.push({ kind: 'added', text: b[j]! });
        j++;
      }
    }
    while (i < m) out.push({ kind: 'removed', text: a[i++]! });
    while (j < n) out.push({ kind: 'added', text: b[j++]! });
  }

  for (let i = prevLines.length - suffix; i < prevLines.length; i++) {
    out.push({ kind: 'same', text: prevLines[i]! });
  }
  return { lines: out, simplified };
}

/**
 * Line-by-line LCS diff between a previous version and the active version.
 * Uses bounded prefix/suffix trimming and O(m*n) LCS DP for clean alignment
 * of insertions, deletions, and unchanged lines without false shifts.
 */
export function computeLineDiff(previousText: string, currentText: string): readonly DiffLine[] {
  return computeLineDiffDetailed(previousText, currentText).lines;
}

export interface BranchCompareDrawerProps {
  readonly currentMessage: ChatMessage;
  readonly priorMessages: readonly ChatMessage[];
  /** Optional 1-based version ordinals corresponding to `priorMessages` (defaults to 1..N). */
  readonly priorVersionNumbers?: readonly number[];
  /** Optional 1-based version ordinal of `currentMessage` (e.g. from `choice.position`). */
  readonly currentVersionNumber?: number;
  /** Disables switching branches while a send or stream is in flight. */
  readonly disabled?: boolean;
  readonly onSwitchBranch?: ((messageId: string) => void) | undefined;
  readonly onClose: () => void;
}

export function BranchCompareDrawer({
  currentMessage,
  priorMessages,
  priorVersionNumbers,
  currentVersionNumber,
  disabled = false,
  onSwitchBranch,
  onClose,
}: BranchCompareDrawerProps) {
  const [selectedIndex, setSelectedIndex] = useState(() => Math.max(0, priorMessages.length - 1));
  const [showAllLines, setShowAllLines] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  tabRefs.current.length = priorMessages.length;

  const clampedIndex = priorMessages.length === 0
    ? 0
    : Math.min(Math.max(0, selectedIndex), priorMessages.length - 1);

  useEffect(() => {
    if (selectedIndex !== clampedIndex) {
      setSelectedIndex(clampedIndex);
    }
  }, [selectedIndex, clampedIndex]);

  const selectedPrior = priorMessages[clampedIndex];

  useEffect(() => {
    setShowAllLines(false);
  }, [selectedPrior, currentMessage]);

  const diffResult = useMemo<LineDiffResult>(() => {
    if (!selectedPrior) return { lines: [], simplified: false };
    return computeLineDiffDetailed(messageText(selectedPrior), messageText(currentMessage));
  }, [selectedPrior, currentMessage]);

  if (!selectedPrior) return null;

  const targetId = bestId(selectedPrior);
  const selectedVersionNumber = priorVersionNumbers?.[clampedIndex] ?? (clampedIndex + 1);
  const totalLines = diffResult.lines.length;
  const isTruncated = !showAllLines && totalLines > DEFAULT_VISIBLE_DIFF_ROWS;
  const visibleLines = isTruncated
    ? diffResult.lines.slice(0, DEFAULT_VISIBLE_DIFF_ROWS)
    : diffResult.lines;

  const headerSubtitle = currentVersionNumber !== undefined
    ? `Version ${selectedVersionNumber} vs active Version ${currentVersionNumber} · ${priorMessages.length + 1} in branch`
    : `${priorMessages.length + 1} in branch`;

  const handleTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const count = priorMessages.length;
    if (count <= 1) return;
    const targetIdx = tabRefs.current.indexOf(event.target as HTMLButtonElement);
    const currentIdx = targetIdx >= 0 ? targetIdx : clampedIndex;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIdx + 1) % count;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIdx - 1 + count) % count;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = count - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    setSelectedIndex(nextIndex);
    setShowAllLines(false);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <section className="message-lineage__retained" aria-label="Compare versions">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
        <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.85em' }}>
          <GitBranch size={13} aria-hidden="true" />
          Compare versions ({headerSubtitle})
        </strong>
        <IconButton size="sm" label="Close version comparison" icon={<X />} onClick={onClose} />
      </div>

      {priorMessages.length > 1 && (
        <div
          style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}
          role="tablist"
          aria-label="Prior versions"
          aria-orientation="horizontal"
          onKeyDown={handleTabListKeyDown}
        >
          {priorMessages.map((msg, idx) => {
            const versionNumber = priorVersionNumbers?.[idx] ?? (idx + 1);
            const isSelected = idx === clampedIndex;
            return (
              <Button
                key={`${bestId(msg) || 'prior'}-${idx}`}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                role="tab"
                aria-selected={isSelected}
                tabIndex={isSelected ? 0 : -1}
                size="sm"
                variant={isSelected ? 'primary' : 'ghost'}
                onClick={() => {
                  setSelectedIndex(idx);
                  setShowAllLines(false);
                }}
              >
                Version {versionNumber} ({messageTone(msg) === 'user' ? 'You' : 'Assistant'})
              </Button>
            );
          })}
        </div>
      )}

      {diffResult.simplified && (
        <p className="message-lineage__note" role="status" style={{ margin: '0 0 8px 0' }}>
          Large transcript: showing a simplified block diff instead of line-by-line LCS alignment.
        </p>
      )}

      <div role="tabpanel" aria-label={`Version ${selectedVersionNumber} diff`}>
        <pre
          style={{
            margin: 0,
            padding: 10,
            overflowX: 'auto',
            fontSize: '0.82em',
            lineHeight: 1.45,
            borderRadius: 6,
            background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
          }}
          aria-label="Version diff"
        >
          {visibleLines.map((line, idx) => {
            const prefix = line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  ';
            const color = line.kind === 'added'
              ? 'var(--tone-ok, #22c55e)'
              : line.kind === 'removed'
                ? 'var(--tone-bad, #ef4444)'
                : 'inherit';
            return (
              <div key={idx} style={{ color, whiteSpace: 'pre-wrap' }}>
                {prefix}
                {line.text}
              </div>
            );
          })}
        </pre>

        {isTruncated && (
          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span className="message-lineage__note" style={{ margin: 0 }}>
              Showing first {DEFAULT_VISIBLE_DIFF_ROWS} of {totalLines} lines.
            </span>
            <Button size="sm" variant="ghost" onClick={() => setShowAllLines(true)}>
              Show all {totalLines} lines
            </Button>
          </div>
        )}
      </div>

      {onSwitchBranch && targetId && (
        <div style={{ marginTop: 8, display: 'flex', justifyContent: 'flex-end' }}>
          <Button
            size="sm"
            disabled={disabled}
            onClick={() => {
              if (!disabled) onSwitchBranch(targetId);
            }}
          >
            Continue from this version
          </Button>
        </div>
      )}
    </section>
  );
}
