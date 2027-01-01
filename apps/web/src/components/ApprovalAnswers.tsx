import { approvalChoices } from '@goodvibes/client-runtime';
import type { ApprovalRecord, ApprovalScope } from '@goodvibes/contracts';
import { useState } from 'react';

/** However long a card is, its answers stay in sight at the lower edge. */
const IN_SIGHT = { position: 'sticky', bottom: 0, paddingBlock: 2, background: 'linear-gradient(var(--warn-soft), var(--warn-soft)), var(--canvas)' } as const;

/** The answers a card offers, short enough to stand in one row beside each other. A screen reader hears each in full. */
export function ApprovalAnswers({ approval, namesKeys = false, onAnswer }: {
  readonly approval: Pick<ApprovalRecord, 'scopes' | 'networkIsolated' | 'takesWhy'>;
  /** The keys on the keyboard answer this card. */
  readonly namesKeys?: boolean;
  readonly onAnswer: (isApproved: boolean, scope?: ApprovalScope, hasNetwork?: boolean, answers?: undefined, why?: string) => void;
}) {
  /** Why it is denied, while that is written. */
  const [why, setWhy] = useState<string>();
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
  if (why !== undefined) {
    return (
      <form
        className="gv-row"
        style={IN_SIGHT}
        onSubmit={(event) => {
          event.preventDefault();
          if (why.trim()) onAnswer(false, undefined, undefined, undefined, why.trim());
        }}
      >
        <input
          className="gv-input"
          style={{ flex: 1, minWidth: 0 }}
          autoFocus
          aria-label="Why you deny it"
          placeholder="Why, or what to do instead"
          value={why}
          onChange={(event) => setWhy(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            setWhy(undefined);
          }}
        />
        <button type="submit" className="gv-btn gv-btn-danger" disabled={!why.trim()}>Deny</button>
        <button type="button" className="gv-btn" onClick={() => setWhy(undefined)}>Back</button>
      </form>
    );
  }
  return (
    <div className="gv-row-wrap" style={IN_SIGHT}>
      {isOffline && (
        <button type="button" className="gv-btn gv-btn-accent" aria-label="Approve once, online" onClick={() => onAnswer(true, 'once', true)}>Approve Online</button>
      )}
      {isOffline ? answer('Offline', 'y', 'once', 'Approve once, offline') : answer('Approve Once', 'y', 'once', 'Approve Once')}
      {answer('This Chat', 'a', 'session', 'Approve for this chat')}
      {answer('This Project', 'w', 'workspace', 'Approve for this project')}
      {answer('Always', '', 'always', 'Approve always', 'Don\'t ask for this again, in any chat')}
      <button type="button" className="gv-btn gv-btn-danger" onClick={() => onAnswer(false)}>{namesKeys ? 'Deny (n)' : 'Deny'}</button>
      {approval.takesWhy && <button type="button" className="gv-btn" aria-label="Deny with a reason" title="Deny it, and tell the agent why" onClick={() => setWhy('')}>Deny Because…</button>}
    </div>
  );
}
