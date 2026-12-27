import type { ReactNode } from 'react';

/** A mailbox, calendar or feed that is connected: how it stands with it, and what can be done with it. */
export function ConnectedRow({ name, detail, state, isProblem = false, children }: {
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

/** Puts the cursor into the first secret of a form, once what was filled into it is drawn. */
export function toSecretOf(form: HTMLElement | null): void {
  requestAnimationFrame(() => form?.querySelector<HTMLInputElement>('input[type="password"]')?.focus());
}
