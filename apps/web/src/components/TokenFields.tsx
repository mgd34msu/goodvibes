import { tokenFieldsFor, type AccountTokens } from '@goodvibes/client-runtime';
import { COLUMN } from './FormField.tsx';

/** The fields that sign GoodVibes in to a mailbox or calendar at Google or Microsoft. */
export function TokenFields({ provider, tokens, onChange }: {
  readonly provider: string;
  readonly tokens: AccountTokens;
  readonly onChange: (tokens: AccountTokens) => void;
}) {
  return tokenFieldsFor(provider).map(({ part, name, help, isSecret }) => (
    <label key={part} style={COLUMN}>
      <input
        className="gv-input"
        type={isSecret ? 'password' : 'text'}
        autoComplete={isSecret ? 'new-password' : 'off'}
        placeholder={name}
        aria-label={name}
        value={tokens[part]}
        onChange={(e) => onChange({ ...tokens, [part]: e.target.value })}
      />
      <span className="gv-muted" style={{ fontSize: 12 }}>{help.charAt(0).toUpperCase()}{help.slice(1)}</span>
    </label>
  ));
}
