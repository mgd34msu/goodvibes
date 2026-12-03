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

/** Simple line-by-line diff between a previous version and the active version. */
export function computeLineDiff(previousText: string, currentText: string): readonly DiffLine[] {
  const prevLines = previousText.split('\n');
  const currLines = currentText.split('\n');
  const out: DiffLine[] = [];
  const max = Math.max(prevLines.length, currLines.length);
  for (let i = 0; i < max; i++) {
    const a = prevLines[i];
    const b = currLines[i];
    if (a === b && a !== undefined) {
      out.push({ kind: 'same', text: a });
    } else {
      if (a !== undefined) out.push({ kind: 'removed', text: a });
      if (b !== undefined) out.push({ kind: 'added', text: b });
    }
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
