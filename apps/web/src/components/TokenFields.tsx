import { tokenFieldsFor, type AccountTokens } from '@goodvibes/client-runtime';

/** The fields that sign GoodVibes in to a mailbox or calendar at Google or Microsoft. */
export function TokenFields({ provider, tokens, onChange }: {
  readonly provider: string;
  readonly tokens: AccountTokens;
  readonly onChange: (tokens: AccountTokens) => void;
}) {
  return tokenFieldsFor(provider).map(({ part, name, help, isSecret }) => (
    <input
      key={part}
      className="gv-input"
      type={isSecret ? 'password' : 'text'}
      autoComplete={isSecret ? 'new-password' : 'off'}
      placeholder={`${name} (${help})`}
      aria-label={name}
      value={tokens[part]}
      onChange={(e) => onChange({ ...tokens, [part]: e.target.value })}
    />
  ));
}
