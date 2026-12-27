/** Asks for the passcode of a chat that was opened with a link. */
import { useState } from 'react';
import { SecretInput } from './SecretInput.tsx';

export function SharePasscode({ message, isOpening, onOpen, onCancel }: {
  readonly message: string;
  readonly isOpening: boolean;
  readonly onOpen: (passcode: string) => void;
  readonly onCancel: () => void;
}) {
  const [passcode, setPasscode] = useState('');
  const isOff = isOpening || !passcode.trim();
  return (
    <div className="gv-banner" role="dialog" aria-label="Passcode of the shared chat" style={{ padding: '8px 12px' }}>
      <form
        className="gv-row-wrap"
        onSubmit={(event) => {
          event.preventDefault();
          if (!isOff) onOpen(passcode);
        }}
      >
        <span style={{ fontSize: 12 }}>{message}</span>
        <SecretInput className="gv-input" aria-label="Share link passcode" placeholder="Enter passcode" value={passcode} disabled={isOpening} onText={setPasscode} />
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff}>{isOpening ? 'Opening…' : 'Open Chat'}</button>
        <button type="button" className="gv-btn" disabled={isOpening} onClick={onCancel}>Cancel</button>
      </form>
    </div>
  );
}
