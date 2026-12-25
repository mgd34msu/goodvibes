/** One subscription in Settings: sign in, sign out, and the link and paste box while signing in. */
export function SubscriptionCard(props: {
  readonly title: string;
  readonly description: string;
  readonly signedIn: boolean;
  readonly signInLabel: string;
  readonly onSignIn: () => void;
  readonly onSignOut: () => void;
  /** Other ways in, such as a stored API key. */
  readonly others?: ReadonlyArray<{ readonly label: string; readonly run: () => void }> | undefined;
  /** The sign-in under way. `authorizationUrl` is missing until the link is known. */
  readonly flow: {
    readonly authorizationUrl?: string | undefined;
    readonly linkLabel: string;
    readonly note?: string | undefined;
    readonly codeField: boolean;
    readonly placeholder: string;
    /** The sign-in is followed by itself, so there is nothing to check by hand. */
    readonly reportsItself?: boolean | undefined;
  } | null;
  readonly onOpenLink: (url: string) => void;
  readonly code: string;
  readonly onCodeChange: (code: string) => void;
  readonly onComplete: () => void;
  readonly onCancel: () => void;
}) {
  const { flow, code } = props;
  const url = flow?.authorizationUrl;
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
          {props.others?.map(({ label, run }) => (
            <button key={label} type="button" className="gv-btn" onClick={run}>
              {label}
            </button>
          ))}
          <button type="button" className="gv-btn gv-btn-accent" onClick={props.onSignIn}>
            {props.signInLabel}
          </button>
        </div>
      </div>
      {flow && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, marginTop: 6 }}>
          <div>
            {url && (
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  e.preventDefault();
                  props.onOpenLink(url);
                }}
              >
                {flow.linkLabel}
              </a>
            )}
            {flow.note}
          </div>
          <div className="gv-row">
            {flow.codeField && (
              <input
                className="gv-input gv-mono"
                style={{ flex: 1 }}
                placeholder={flow.placeholder}
                value={code}
                onChange={(e) => props.onCodeChange(e.target.value)}
              />
            )}
            {flow.codeField && (
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={flow.reportsItself === true && !code.trim()}
                onClick={props.onComplete}
              >
                {code.trim() || flow.reportsItself ? 'Complete Sign-In' : 'Check Status'}
              </button>
            )}
            <button type="button" className="gv-btn" onClick={props.onCancel}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
