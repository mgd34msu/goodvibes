/** One subscription in Settings: sign in, sign out, and what is to be done elsewhere while signing in. */
import { keyHoldReason, keyInEnvironmentNote } from '@goodvibes/contracts';
import { WithFullRights } from '../lib/rights.ts';
import type { SubscriptionSignIn } from '../lib/use-subscription-sign-in.ts';
import { AccountCardHeader } from './AccountCardHeader.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import type { ProviderEntry } from './settings-sections.ts';
import { WebLink } from './WebLink.tsx';

export function SubscriptionCard(props: {
  /** The id of its provider. */
  readonly row: string;
  readonly title: string;
  readonly description: string;
  readonly account: ProviderEntry | undefined;
  /** Where the page to sign in on belongs to. */
  readonly provider: string;
  readonly signIn: SubscriptionSignIn;
  readonly onSignOut: () => void;
}) {
  const { title, description, account, provider, signIn, onSignOut } = props;
  const { open, typed } = signIn;
  const isSignedIn = account?.configured === true && !account.hold;
  return (
    <div className="gv-card" data-row={props.row}>
      <AccountCardHeader
        name={title}
        line={(
          <>
            {isSignedIn && !account.keyPlace?.isVariable && 'Signed in. '}{description}
            {account?.keyPlace?.isVariable && <div>{keyInEnvironmentNote(account.keyPlace.name)}</div>}
            {account?.hold && keyHoldReason(account.hold) && <div style={{ color: 'var(--text)', overflowWrap: 'anywhere' }}>{keyHoldReason(account.hold)}</div>}
          </>
        )}
      >
        <WithFullRights instead={!isSignedIn && <span className="gv-muted">Not signed in</span>}>{(account?.configured || account?.keyPlace) && <button type="button" className="gv-btn" onClick={onSignOut}>Sign out</button>}
        <button type="button" className={`gv-btn ${isSignedIn ? '' : 'gv-btn-accent'}`} onClick={() => void signIn.start()}>
          {isSignedIn ? 'Change account' : `Sign in with ${provider}`}
        </button></WithFullRights>
      </AccountCardHeader>
      {open && (
        <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, marginTop: 6 }}>
          <div>
            <WebLink href={open.address}>Open the sign-in page of {provider}</WebLink>
            {open.userCode ? <> and enter the code <strong className="gv-mono">{open.userCode}</strong>.</> : '.'}
            {' '}{signIn.look
              ? 'Over this connection, GoodVibes needs your passkey to see whether you are done.'
              : 'It is noticed here when you are done.'}
          </div>
          <form
            style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
            onSubmit={(e) => {
              e.preventDefault();
              void signIn.complete();
            }}
          >
            {!open.userCode && (
              <Field label="If the last page does not load, paste its address here.">
                <input
                  {...AS_TYPED}
                  className="gv-input gv-mono"
                  autoComplete="off"
                  value={typed}
                  onChange={(e) => signIn.setTyped(e.target.value)}
                />
              </Field>
            )}
            <div className="gv-row-wrap">
              {!open.userCode && <button type="submit" className="gv-btn gv-btn-accent" disabled={!typed.trim()}>Complete Sign-In</button>}
              {signIn.look && <button type="button" className="gv-btn" onClick={() => void signIn.look?.()}>I have signed in</button>}
              <button type="button" className="gv-btn" onClick={() => void signIn.cancel()}>Cancel</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
