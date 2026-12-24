/**
 * Makes the user's own chat account known on a channel where several accounts can write: Slack, Discord,
 * and WhatsApp set to accept any number. The account ID field sits beside it; this is the one-time code.
 */
export function ChannelAccountSetup(props: {
  readonly kind: string;
  readonly label: string;
  readonly hasAccount: boolean;
  readonly code: string | undefined;
  /** The button that starts the listener, when the channel has one and it is not running. */
  readonly startLabel: string | undefined;
  readonly onCreateCode: () => void;
}) {
  const { kind, label, hasAccount, code, startLabel, onCreateCode } = props;
  const createButton = (text: string) => (
    <button type="button" className="gv-btn" aria-label={`${text} for ${label}`} onClick={onCreateCode}>
      {text}
    </button>
  );
  if (hasAccount && !code) {
    return <div style={{ marginTop: 4 }}>{createButton('Add another account of yours')}</div>;
  }
  return (
    <div
      className={hasAccount ? undefined : 'gv-banner-warn'}
      role="status"
      data-testid="channel-account-setup"
      style={{ marginTop: 4, fontSize: 12 }}
    >
      {!hasAccount && (
        <div>
          <strong>Nobody can write to GoodVibes here yet, you included.</strong> Your own account has to be added first.
        </div>
      )}
      {code ? (
        <>
          <div>Send this code once in the channel from your own account:</div>
          <div className="gv-row-wrap" style={{ gap: 8, alignItems: 'center', margin: '4px 0' }}>
            <code style={{ fontSize: 15, userSelect: 'all' }}>{code}</code>
            {createButton('New code')}
          </div>
          <div className="gv-muted" style={{ fontSize: 11 }}>
            GoodVibes then remembers that account as yours. The code works once, and the agent does not see it.
            {!hasAccount && ' You can also enter your account ID above.'}
          </div>
          {startLabel && (
            <div style={{ fontSize: 11 }}>
              {`Press ${startLabel} first, so the code can arrive${kind === 'slack' ? ', unless Slack sends messages here by webhook' : ''}.`}
            </div>
          )}
        </>
      ) : (
        <div className="gv-row-wrap" style={{ gap: 8, alignItems: 'center' }}>
          <span>Create a code and send it in the channel from that account, or enter the account ID above.</span>
          {createButton('Create code')}
        </div>
      )}
    </div>
  );
}
