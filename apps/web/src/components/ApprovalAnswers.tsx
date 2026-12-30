import { approvalChoices } from '@goodvibes/client-runtime';
import type { ApprovalRecord, ApprovalScope } from '@goodvibes/contracts';

/** The answers a card offers, short enough to stand in one row beside each other. A screen reader hears each in full. */
export function ApprovalAnswers({ approval, namesKeys = false, onAnswer }: {
  readonly approval: Pick<ApprovalRecord, 'scopes' | 'networkIsolated'>;
  /** The keys on the keyboard answer this card. */
  readonly namesKeys?: boolean;
  readonly onAnswer: (isApproved: boolean, scope?: ApprovalScope, hasNetwork?: boolean) => void;
}) {
  const choices = approvalChoices(approval);
  const isOffline = approval.networkIsolated === true;
  const answer = (words: string, key: string, scope: ApprovalScope, inFull: string, title?: string) => choices.includes(scope) && (
    <button
      type="button"
      className={`gv-btn ${scope === 'once' && !isOffline ? 'gv-btn-accent' : ''}`}
      aria-label={inFull}
      title={title}
      onClick={() => onAnswer(true, scope)}
    >
      {namesKeys && key ? `${words} (${key})` : words}
    </button>
  );
  return (
    <div className="gv-row-wrap">
      {isOffline && (
        <button type="button" className="gv-btn gv-btn-accent" aria-label="Approve once, online" onClick={() => onAnswer(true, 'once', true)}>Approve Online</button>
      )}
      {isOffline ? answer('Offline', 'y', 'once', 'Approve once, offline') : answer('Approve Once', 'y', 'once', 'Approve Once')}
      {answer('For This Chat', 'a', 'session', 'Approve for this chat')}
      {answer('For This Project', 'w', 'workspace', 'Approve for this project')}
      {answer('Always', '', 'always', 'Approve always', 'Don\'t ask for this again, in any chat')}
      <button type="button" className="gv-btn gv-btn-danger" onClick={() => onAnswer(false)}>{namesKeys ? 'Deny (n)' : 'Deny'}</button>
    </div>
  );
}
