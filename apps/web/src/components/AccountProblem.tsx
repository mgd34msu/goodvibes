import type { ProgramAccountSettings } from '@goodvibes/contracts/programs';

/** Why the account of a program cannot be used. */
export function AccountProblem({ account, onReadAgain }: { readonly account: ProgramAccountSettings; readonly onReadAgain: () => void }) {
  if (!account.problem) return null;
  return (
    <div className="gv-row-between" style={{ fontSize: 12 }}>
      <span role="alert" style={{ color: 'var(--warn)' }}>{account.problem}</span>
      {account.canReadAgain && <button type="button" className="gv-btn" onClick={onReadAgain}>Read again</button>}
    </div>
  );
}
