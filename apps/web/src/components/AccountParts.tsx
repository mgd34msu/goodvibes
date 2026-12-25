import type { ProgramAccountSettings } from '@goodvibes/contracts/programs';

/** Two letters in the colour of an account, where a program has more than one. */
export function AccountMark({ mark, color }: { readonly mark: string | undefined; readonly color: string | undefined }) {
  if (!mark) return null;
  return (
    <span
      aria-hidden="true"
      className="gv-pill"
      style={{ padding: '0 6px', fontWeight: 600, ...(color ? { color, borderColor: color } : {}) }}
    >
      {mark}
    </span>
  );
}

/** What is wrong with an account, or not as one may expect. */
export function AccountRemarks({ account, onReadAgain }: { readonly account: ProgramAccountSettings; readonly onReadAgain: () => void }) {
  const { problem, warning } = account;
  return (
    <>
      {problem && (
        <div className="gv-row-between" style={{ fontSize: 12 }}>
          <span role="alert" style={{ color: 'var(--warn)' }}>{problem}</span>
          {account.canReadAgain && <button type="button" className="gv-btn" onClick={onReadAgain}>Read again</button>}
        </div>
      )}
      {warning && <span className="gv-muted" style={{ fontSize: 12 }}>{warning}</span>}
    </>
  );
}
