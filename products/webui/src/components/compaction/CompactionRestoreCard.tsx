/**
 * CompactionRestoreCard, inline compaction boundary card rendered in Chat and
 * Work session timelines whenever a compaction handoff or receipt is present.
 *
 * Surfaces tokens freed, messages summarized, snapshot id, and a working
 * "Restore pre-compaction context" action wired to
 * `platformClient.operator.sessions.compaction.restore(...)` (which invokes
 * `session.compactions.restore` on the daemon). If the session is owned by a
 * terminal process rather than the daemon, the daemon's honest refusal is shown
 * alongside how to restore from This conversation → Controls or the command palette.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { History, RotateCcw } from 'lucide-react';
import { client as platformClient, type SessionCompactionRestoreResult } from '../../lib/goodvibes';
import { outcomeLabel, outcomeTone, type CompactionReceipt } from '../../lib/compaction';
import { formatError } from '../../lib/errors';
import { queryKeys } from '../../lib/queries';
import { Button } from '../ui/Button';
import { MarkdownMessage } from '../MarkdownMessage';
import '../../styles/components/compaction-restore-card.css';

export interface CompactionRestoreCardProps {
  /** Session owning this compaction boundary. */
  readonly sessionId: string;
  /** Live compaction receipt when available (tokens/messages/quality/snapshotId). */
  readonly receipt?: CompactionReceipt | undefined;
  /** Explicit snapshot id override (defaults to `receipt?.snapshotId` or `'latest'`). */
  readonly snapshotId?: string | undefined;
  /** Compactor-authored continuation text to display folded beneath the card. */
  readonly handoffText?: string | undefined;
  /** Disable restore while a turn is actively streaming. */
  readonly disabled?: boolean | undefined;
  /** Optional callback after a successful restore. */
  readonly onRestored?: ((result: SessionCompactionRestoreResult) => void) | undefined;
}

export function CompactionRestoreCard({
  sessionId,
  receipt,
  snapshotId,
  handoffText,
  disabled = false,
  onRestored,
}: CompactionRestoreCardProps) {
  const queryClient = useQueryClient();
  const effectiveSnapshot = snapshotId?.trim() || receipt?.snapshotId?.trim() || 'latest';
  const canRestore = Boolean(sessionId) && (!receipt || receipt.outcome === 'applied');

  const restore = useMutation({
    mutationFn: (): Promise<SessionCompactionRestoreResult> =>
      platformClient.operator.sessions.compaction.restore(sessionId, effectiveSnapshot),
    onSuccess: async (result) => {
      onRestored?.(result);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.sessions }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sessionMessages(sessionId) }),
        queryClient.invalidateQueries({ queryKey: ['companion-chat', sessionId, 'messages'] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.hostedSessionsAll }),
      ]);
    },
  });

  const savedTokens = receipt ? Math.max(0, receipt.tokensBefore - receipt.tokensAfter) : 0;
  const savedPct = receipt && receipt.tokensBefore > 0
    ? Math.round((savedTokens / receipt.tokensBefore) * 100)
    : 0;
  const summarizedMessages = receipt ? Math.max(0, receipt.messagesBefore - receipt.messagesAfter) : 0;
  const triggerTitle = receipt
    ? (receipt.trigger === 'auto' ? 'Auto-compaction' : 'Manual compaction')
    : 'Context compacted';

  return (
    <div className="compaction-restore-card" role="region" aria-label="Compaction restore card">
      <div className="compaction-restore-card__header">
        <span className="compaction-restore-card__title">
          <History size={14} aria-hidden="true" />
          <span>{triggerTitle}</span>
          {receipt && (
            <span className={`badge ${outcomeTone(receipt)}`}>
              {outcomeLabel(receipt.outcome)}
            </span>
          )}
        </span>
        {effectiveSnapshot !== 'latest' && (
          <span className="compaction-restore-card__snapshot">{effectiveSnapshot}</span>
        )}
      </div>

      {receipt && (
        <div className="compaction-restore-card__meta">
          {receipt.outcome === 'applied' ? (
            <>
              <span>
                {receipt.messagesBefore} → {receipt.messagesAfter} messages
                {summarizedMessages > 0 ? ` (${summarizedMessages} summarized)` : ''}
              </span>
              <span>·</span>
              <span>
                ~{receipt.tokensBefore.toLocaleString()} → ~{receipt.tokensAfter.toLocaleString()} tokens
                {savedTokens > 0 ? ` (saved ~${savedTokens.toLocaleString()}, ${savedPct}%)` : ''}
              </span>
            </>
          ) : (
            <span>
              Context retained at ~{receipt.tokensBefore.toLocaleString()} tokens across {receipt.messagesBefore} messages
            </span>
          )}
          {receipt.strategy && (
            <>
              <span>·</span>
              <span>{receipt.strategy}</span>
            </>
          )}
          {receipt.qualityGrade && (
            <>
              <span>·</span>
              <span>grade {receipt.qualityGrade}</span>
            </>
          )}
          {receipt.detail && (
            <>
              <span>·</span>
              <span>{receipt.detail}</span>
            </>
          )}
        </div>
      )}

      {canRestore && (
        <div className="compaction-restore-card__actions">
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled || restore.isPending}
            onClick={() => restore.mutate()}
          >
            <RotateCcw size={13} aria-hidden="true" />
            {restore.isPending ? 'Restoring…' : 'Restore pre-compaction context'}
          </Button>
          <span className="compaction-restore-card__hint">
            Or open This conversation → Controls or the command palette (<code>Ctrl+P</code> → Restore conversation before a compaction) in a terminal app
          </span>
        </div>
      )}

      {restore.isSuccess && (
        <p className="compaction-restore-card__status compaction-restore-card__status--ok" role="status">
          {restore.data.text || 'Pre-compaction context restored.'}
        </p>
      )}

      {restore.isError && (
        <p className="compaction-restore-card__status compaction-restore-card__status--error" role="alert">
          {formatError(restore.error)}{' '}
          If this session runs in a terminal app, open This conversation → Controls or press <code>Ctrl+P</code> → Restore conversation before a compaction there (snapshot <code>{effectiveSnapshot}</code>).
        </p>
      )}

      {handoffText && (
        <details className="message-compaction-handoff compaction-restore-card__details">
          <summary>
            Compaction handoff: context re-injected after compaction ({handoffText.split('\n').length} lines)
          </summary>
          <MarkdownMessage content={handoffText} />
        </details>
      )}
    </div>
  );
}
