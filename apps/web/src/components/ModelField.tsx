/** One of the models of a speech service, or one whose name is typed. */
import { useState } from 'react';
import { PART_WORDS as WORDS } from '@goodvibes/client-runtime/voice-pipeline';
import { AS_TYPED } from './FormField.tsx';

const ANOTHER = '…';

export function ModelField({ label, models, value, isOff, onChange }: {
  readonly label: string;
  /** Empty when the service doesn't say which it has. */
  readonly models: readonly string[];
  /** Empty for the one it takes by itself. */
  readonly value: string;
  readonly isOff: boolean;
  readonly onChange: (model: string) => void;
}) {
  const [typed, setTyped] = useState<string>();
  if (typed !== undefined) {
    return (
      <form
        className="gv-row"
        onSubmit={(event) => {
          event.preventDefault();
          setTyped(undefined);
          if (typed.trim() !== value) onChange(typed.trim());
        }}
      >
        <input {...AS_TYPED} className="gv-input gv-mono" aria-label={label} placeholder={WORDS.model} autoFocus value={typed} onChange={(event) => setTyped(event.target.value)} />
        <button type="submit" className="gv-btn" disabled={isOff}>Use</button>
      </form>
    );
  }
  return (
    <select
      className="gv-select"
      style={{ minWidth: 0 }}
      aria-label={label}
      value={value}
      disabled={isOff}
      onChange={({ target }) => {
        if (target.value === ANOTHER) setTyped(value);
        else onChange(target.value);
      }}
    >
      <option value="">{WORDS.usualModel}</option>
      {[...new Set([...models, ...(value ? [value] : [])])].map((model) => <option key={model} value={model}>{model}</option>)}
      <option value={ANOTHER}>{WORDS.otherModel}</option>
    </select>
  );
}
