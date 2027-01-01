import type { ReactNode } from 'react';

/** The top of the card of an account: its name, how it stands, its switch in the corner, and its buttons below. */
export function AccountCardHeader({ name, line, corner, children }: {
  readonly name: ReactNode;
  readonly line: ReactNode;
  readonly corner?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <>
      <div className="gv-account-head">
        <div style={{ minWidth: 0 }}>
          <strong>{name}</strong>
          <div className="gv-muted" style={{ fontSize: 11 }}>{line}</div>
        </div>
        {corner}
      </div>
      {children && <div className="gv-row-wrap gv-account-buttons">{children}</div>}
    </>
  );
}
