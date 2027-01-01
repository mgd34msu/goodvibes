/** A field of a form in the settings with its label, and the one for a key, whose value the service never hands out. */
import type { ReactNode } from 'react';
import { SecretInput } from './SecretInput.tsx';

export const AS_TYPED = { autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false } as const;
export const COLUMN = { display: 'flex', flexDirection: 'column', gap: 4 } as const;
export const NOTE = { color: 'var(--text-3)', fontSize: 12 } as const;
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

/** Enter in one of its fields does what its button does. */
export function Form({ onSubmit, children }: { readonly onSubmit: () => void; readonly children: ReactNode }) {
  return (
    <form
      className="gv-dest-stack"
      style={{ gap: 8 }}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  );
}

export function KeyField(props: {
  readonly typed: string;
  readonly isRemoved: boolean;
  /** One is stored. */
  readonly hasKey: boolean;
  readonly isRemovable: boolean;
  readonly placeholder?: string | undefined;
  readonly help?: string | undefined;
  readonly onChange: (typed: string, isRemoved: boolean) => void;
}) {
  const { typed, isRemoved, hasKey, isRemovable, placeholder = '', help, onChange } = props;
  return (
    <Field label="Key" help={help}>
      <span className="gv-row">
        <SecretInput
          {...AS_TYPED}
          className="gv-input gv-mono"
          style={{ flex: 1, minWidth: 0 }}
          autoComplete="new-password"
          placeholder={isRemoved ? 'Removed when you save' : hasKey ? 'Stored' : placeholder}
          disabled={isRemoved}
          value={typed}
          onText={(text) => onChange(text, false)}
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
