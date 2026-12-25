/** One subscription in Settings: sign in, sign out, and the link and paste box while signing in. */
export function SubscriptionCard(props: {
  readonly title: string;
  readonly description: string;
  readonly signedIn: boolean;
  readonly signInLabel: string;
  readonly onSignIn: () => void;
  readonly onSignOut: () => void;
  /** The sign-in under way. */
  readonly flow: {
    readonly authorizationUrl: string;
    readonly linkLabel: string;
    readonly note: string;
    readonly placeholder: string;
  } | null;
  readonly onOpenLink: (url: string) => void;
  readonly code: string;
  readonly onCodeChange: (code: string) => void;
  readonly onComplete: () => void;
  readonly onCancel: () => void;
}) {
  const { flow, code } = props;
  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <div>
          <strong>{props.title}</strong>
          <div className="gv-muted" style={{ fontSize: 11 }}>{props.description}</div>
        </div>
        <div className="gv-row-wrap">
          {props.signedIn && (
            <button type="button" className="gv-btn" onClick={props.onSignOut}>
              Sign Out
            </button>
          )}
          <button type="button" className="gv-btn gv-btn-accent" onClick={props.onSignIn}>
            {props.signInLabel}
          </button>
        </div>
      </div>
      {flow && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, marginTop: 6 }}>
          <div>
            <a
              href={flow.authorizationUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault();
                props.onOpenLink(flow.authorizationUrl);
              }}
            >
              {flow.linkLabel}
            </a>
            {flow.note}
          </div>
          <div className="gv-row">
            <input
              className="gv-input gv-mono"
              style={{ flex: 1 }}
              placeholder={flow.placeholder}
              value={code}
              onChange={(e) => props.onCodeChange(e.target.value)}
            />
            <button type="button" className="gv-btn gv-btn-accent" onClick={props.onComplete}>
              {code.trim() ? 'Complete Sign-In' : 'Check Status'}
            </button>
            <button type="button" className="gv-btn" onClick={props.onCancel}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
