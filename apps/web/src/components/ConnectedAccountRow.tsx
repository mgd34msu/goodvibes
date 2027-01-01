import type { ReactNode } from 'react';

/** A mailbox, calendar or feed that is connected: how it stands with it, and what can be done with it. */
export function ConnectedAccountRow({ name, detail, state, isProblem = false, children }: {
  readonly name: string;
  readonly detail: string;
  readonly state?: string | undefined;
  readonly isProblem?: boolean | undefined;
  readonly children?: ReactNode;
}) {
  return (
    // On a phone the buttons go below the text, so that it isn't squeezed beside them.
    <div className="gv-row-between" data-row={`${name} ${detail}`} style={{ fontSize: 12, flexWrap: 'wrap' }}>
      <div style={{ flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere' }}>
        <strong>{name}</strong> <span className="gv-muted">{detail}</span>
        {state && <div className={isProblem ? 'gv-text-danger' : 'gv-muted'} role={isProblem ? 'alert' : undefined} style={{ fontSize: 11 }}>{state}</div>}
      </div>
      <div className="gv-row-wrap" style={{ gap: 4, flexShrink: 0 }}>{children}</div>
    </div>
  );
}

/** Takes a connected mailbox or calendar into the form: to change its server or password, or to sign in to it again. */
export function ChangeButton({ name, hasServer, onClick }: { readonly name: string; readonly hasServer: boolean; readonly onClick: () => void }) {
  return (
    <button type="button" className="gv-btn" aria-label={hasServer ? `Change server or password of ${name}` : `Sign in again to ${name}`} onClick={onClick}>
      {hasServer ? 'Change Server or Password' : 'Sign In Again'}
    </button>
  );
}

/** Puts the cursor into the first field of a form, or into its first secret, once what was filled into it is drawn. */
export function toFormOf(form: HTMLElement | null, isToSecret: boolean): void {
  requestAnimationFrame(() => form?.querySelector<HTMLInputElement>(isToSecret ? 'input[type="password"]' : 'input')?.focus());
}
