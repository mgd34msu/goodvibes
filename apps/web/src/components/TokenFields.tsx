import { tokenFieldsFor, type AccountTokens } from '@goodvibes/client-runtime';
import { AS_TYPED, Field } from './FormField.tsx';

/** The fields that sign GoodVibes in to a mailbox or calendar at Google or Microsoft. */
export function TokenFields({ provider, tokens, onChange }: {
  readonly provider: string;
  readonly tokens: AccountTokens;
  readonly onChange: (tokens: AccountTokens) => void;
}) {
  return tokenFieldsFor(provider).map(({ part, name, help, isSecret }) => (
    <Field key={part} label={name} help={help.charAt(0).toUpperCase() + help.slice(1)}>
      <input
        {...AS_TYPED}
        className="gv-input"
        type={isSecret ? 'password' : 'text'}
        autoComplete={isSecret ? 'new-password' : 'off'}
        aria-label={name}
        value={tokens[part]}
        onChange={(e) => onChange({ ...tokens, [part]: e.target.value })}
      />
    </Field>
  ));
}
