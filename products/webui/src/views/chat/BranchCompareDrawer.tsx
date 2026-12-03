/**
 * BranchCompareDrawer — read-only version comparison and explicit branch switch
 * drawer for edited/regenerated conversation turns in WebUI Chat.
 */

import { useMemo, useState } from 'react';
import { GitBranch, X } from 'lucide-react';
import type { ChatMessage } from './types';
import { bestId, messageText, messageTone } from './message-utils';
import { Button } from '../../components/ui/Button';
import { IconButton } from '../../components/ui/IconButton';

export interface DiffLine {
  readonly kind: 'same' | 'added' | 'removed';
  readonly text: string;
}

/**
 * Line-by-line LCS diff between a previous version and the active version.
 * Uses bounded prefix/suffix trimming and O(m*n) LCS DP for clean alignment
 * of insertions, deletions, and unchanged lines without false shifts.
 */
export function computeLineDiff(previousText: string, currentText: string): readonly DiffLine[] {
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

  // Guard extreme transcripts (> 400k DP cells) with a clean remove-then-add block.
  if (m * n > 400_000) {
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
  return out;
}

export interface BranchCompareDrawerProps {
  readonly currentMessage: ChatMessage;
  readonly priorMessages: readonly ChatMessage[];
  readonly onSwitchBranch?: ((messageId: string) => void) | undefined;
  readonly onClose: () => void;
}

export function BranchCompareDrawer({
  currentMessage,
  priorMessages,
  onSwitchBranch,
  onClose,
}: BranchCompareDrawerProps) {
  const [selectedIndex, setSelectedIndex] = useState(Math.max(0, priorMessages.length - 1));
  const selectedPrior = priorMessages[selectedIndex] ?? priorMessages[0];

  const diffLines = useMemo(() => {
    if (!selectedPrior) return [];
    return computeLineDiff(messageText(selectedPrior), messageText(currentMessage));
  }, [selectedPrior, currentMessage]);

  if (!selectedPrior) return null;

  const targetId = bestId(selectedPrior);

  return (
    <section className="message-lineage__retained" aria-label="Compare versions">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
        <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.85em' }}>
          <GitBranch size={13} aria-hidden="true" />
          Compare versions ({priorMessages.length + 1} in branch)
        </strong>
        <IconButton size="sm" label="Close version comparison" icon={<X />} onClick={onClose} />
      </div>

      {priorMessages.length > 1 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }} role="tablist" aria-label="Prior versions">
          {priorMessages.map((msg, idx) => (
            <Button
              key={`${bestId(msg) || 'prior'}-${idx}`}
              size="sm"
              variant={idx === selectedIndex ? 'primary' : 'ghost'}
              onClick={() => setSelectedIndex(idx)}
            >
              Version {idx + 1} ({messageTone(msg) === 'user' ? 'You' : 'Assistant'})
            </Button>
          ))}
        </div>
      )}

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
        {diffLines.map((line, idx) => {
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

      {onSwitchBranch && targetId && (
        <div style={{ marginTop: 8, display: 'flex', justifyContent: 'flex-end' }}>
          <Button size="sm" onClick={() => onSwitchBranch(targetId)}>
            Continue from this version
          </Button>
        </div>
      )}
    </section>
  );
}
