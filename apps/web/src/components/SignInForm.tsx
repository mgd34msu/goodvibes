/** Asks for what a service outside needs to let GoodVibes in. */
import { useState } from 'react';
import { filledIn, keyFieldHelp, type AccessField } from '@goodvibes/client-runtime';
import { emptiedSince } from '../lib/typed-text.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { SecretInput } from './SecretInput.tsx';

type Typed = Readonly<Record<string, string>>;

export function SignInForm({ fields, inEnvironment = [], given, isBusy, onSave }: {
  readonly fields: readonly AccessField[];
  /** The names that are taken from the environment GoodVibes was started with. */
  readonly inEnvironment?: readonly string[] | undefined;
  /** The address of another server than the saved one, by its field. The key that is saved must not go there, so it takes a new one. */
  readonly given?: Typed | undefined;
  readonly isBusy: boolean;
  readonly onSave: (typed: Typed) => Promise<boolean>;
}) {
  const [typed, setTyped] = useState<Typed>({});
  const all = { ...given, ...typed };
  const filled = filledIn(all);
  const firstSecret = fields.find(({ isSecret }) => isSecret);
  const isReady = given && firstSecret ? firstSecret.key in filled : Object.keys(filled).length > 0;
  const save = async (): Promise<void> => {
    const emptied = emptiedSince();
    // What was typed stays when it was not taken.
    if (!await onSave(all)) return;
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
        {fields.map((field) => {
          const { key, label, isSecret } = field;
          return (
            <Field key={key} label={label} help={keyFieldHelp(field, inEnvironment)}>
              <SecretInput
                {...AS_TYPED}
                className="gv-input"
                autoComplete={isSecret ? 'new-password' : 'off'}
                isShown={!isSecret}
                value={all[key] ?? ''}
                onText={(text) => setTyped((now) => ({ ...now, [key]: text }))}
              />
            </Field>
          );
        })}
      </div>
      <div className="gv-row-wrap">
        <button type="submit" className="gv-btn" disabled={isBusy || !isReady}>Save the sign-in</button>
        {!given && <span className="gv-muted" style={{ fontSize: 12 }}>A field you leave empty stays as it is saved.</span>}
      </div>
    </form>
  );
}
