import { useEffect, useState } from 'react';
import { emptiedSince } from '../lib/typed-text.ts';
import { SecretInput } from './SecretInput.tsx';

/** Whether the CVV of a stored card is stored too, and the field to enter it. */
export function CardCvvField(props: {
  readonly cardName: string;
  readonly stored: boolean;
  /** Hands the CVV over; `done` empties the field once it is stored. */
  readonly onEnter: (cvv: string, done: () => void) => void;
}) {
  const { cardName, stored, onEnter } = props;
  const [cvv, setCvv] = useState('');
  // It doesn't stay on a tab or a page that isn't shown
  useEffect(() => () => setCvv(''), []);
  return (
    <form
      className="gv-row-wrap"
      style={{ width: '100%' }}
      onSubmit={(e) => {
        e.preventDefault();
        if (cvv.length < 3) return;
        const emptied = emptiedSince();
        onEnter(cvv, () => setCvv(emptied(cvv)));
      }}
    >
      <span className={stored ? 'gv-pill gv-pill-ok' : 'gv-pill gv-pill-warn'}>{stored ? 'CVV stored' : 'CVV missing'}</span>
      <SecretInput
        className="gv-input"
        inputMode="numeric"
        autoComplete="off"
        style={{ width: 80 }}
        placeholder="CVV"
        aria-label={`CVV of ${cardName}`}
        maxLength={4}
        value={cvv}
        onText={(text) => setCvv(text.replace(/\D/g, '').slice(0, 4))}
      />
      <button type="submit" className="gv-btn" disabled={cvv.length < 3}>{stored ? 'Replace CVV' : 'Store CVV'}</button>
    </form>
  );
}
