/** Asks for what a service outside needs to let GoodVibes in. */
import { useState } from 'react';
import { filledIn, type AccessField } from '@goodvibes/client-runtime';
import { emptiedSince } from '../lib/typed-text.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { SecretInput } from './SecretInput.tsx';

export function SignInForm({ fields, isBusy, onSave }: {
  readonly fields: readonly AccessField[];
  readonly isBusy: boolean;
  readonly onSave: (typed: Readonly<Record<string, string>>) => Promise<boolean>;
}) {
  const [typed, setTyped] = useState<Readonly<Record<string, string>>>({});
  const save = async (): Promise<void> => {
    const emptied = emptiedSince();
    // What was typed stays when it was not taken.
    if (!await onSave(typed)) return;
    const left = new Map(Object.entries(typed).map(([key, sent]) => [key, emptied(sent)]));
    setTyped((now) => Object.fromEntries(Object.entries(now).map(([key, text]) => [key, left.get(key)?.(text) ?? text])));
  };
  return (
    <form
      className="gv-dest-stack"
      style={{ gap: 8 }}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))', gap: 8 }}>
        {fields.map(({ key, label, isSecret, help }) => (
          <Field key={key} label={label} help={help}>
            <SecretInput
              {...AS_TYPED}
              className="gv-input"
              autoComplete={isSecret ? 'new-password' : 'off'}
              isShown={!isSecret}
              value={typed[key] ?? ''}
              onText={(text) => setTyped((now) => ({ ...now, [key]: text }))}
            />
          </Field>
        ))}
      </div>
      <div className="gv-row-wrap">
        <button type="submit" className="gv-btn" disabled={isBusy || Object.keys(filledIn(typed)).length === 0}>Save the sign-in</button>
        <span className="gv-muted" style={{ fontSize: 12 }}>A field you leave empty stays as it is saved.</span>
      </div>
    </form>
  );
}
