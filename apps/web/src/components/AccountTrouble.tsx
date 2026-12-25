/** Above the message box: why the account of the conversation takes no message, and which one can go on. */
import type { AccountChoice } from '@goodvibes/client-runtime';

export function AccountTrouble(props: {
  readonly trouble: string;
  readonly choices: readonly AccountChoice[];
  readonly onGoOn: (accountId: string) => void;
  readonly onChoose: () => void;
  readonly onOpenSettings: () => void;
}) {
  const usable = props.choices.filter(({ blocked, isCurrent }) => !blocked && !isCurrent);
  const canGoOn = usable.filter(({ note }) => note === undefined);
  return (
    <div className="gv-banner-warn" style={{ margin: '0 14px 8px' }} role="status">
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span>{props.trouble}</span>
        <div className="gv-row-wrap">
          {canGoOn.map(({ account }) => (
            <button key={account.id} type="button" className="gv-btn gv-btn-accent" onClick={() => props.onGoOn(account.id)}>
              Go on with {account.name}
            </button>
          ))}
          {usable.length > canGoOn.length && <button type="button" className="gv-btn" onClick={props.onChoose}>Choose another account</button>}
          <button type="button" className="gv-btn" onClick={props.onOpenSettings}>Settings</button>
        </div>
      </div>
    </div>
  );
}
