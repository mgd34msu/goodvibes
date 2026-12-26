/** A field of a form in the settings with its label, and the one for a key, whose value the service never hands out. */
import type { ReactNode } from 'react';

export const AS_TYPED = { autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false } as const;
export const COLUMN = { display: 'flex', flexDirection: 'column', gap: 4 } as const;
export const WARNING = { color: 'var(--warn)', fontSize: 12 } as const;

export function Field(props: { readonly label: string; readonly help?: string | undefined; readonly children: ReactNode }) {
  return (
    <label style={COLUMN}>
      <span>{props.label}</span>
      {props.children}
      {props.help && <span className="gv-muted" style={{ fontSize: 12 }}>{props.help}</span>}
    </label>
  );
}

export function KeyField(props: {
  readonly typed: string;
  readonly isRemoved: boolean;
  /** There is one for the address that is typed. */
  readonly hasKey: boolean;
  readonly isRemovable: boolean;
  readonly help?: string | undefined;
  readonly onChange: (typed: string, isRemoved: boolean) => void;
}) {
  const { typed, isRemoved, hasKey, isRemovable, help, onChange } = props;
  return (
    <Field label="Key" help={help}>
      <span className="gv-row">
        <input
          {...AS_TYPED}
          className="gv-input gv-mono"
          style={{ flex: 1, minWidth: 0 }}
          type="password"
          autoComplete="new-password"
          placeholder={isRemoved ? 'Removed when you save' : hasKey ? 'Stored. Type a new one to replace it.' : ''}
          disabled={isRemoved}
          value={typed}
          onChange={(event) => onChange(event.target.value, false)}
        />
        {(isRemovable || isRemoved) && (
          <button type="button" className="gv-btn" onClick={() => onChange('', !isRemoved)}>
            {isRemoved ? 'Keep it' : 'Remove'}
          </button>
        )}
      </span>
    </Field>
  );
}
