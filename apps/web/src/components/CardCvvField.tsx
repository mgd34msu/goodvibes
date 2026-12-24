import { useState } from 'react';

/** Whether a CVV is held for a stored card, and the field to give one for its next purchase. */
export function CardCvvField(props: {
  readonly cardName: string;
  readonly held: boolean;
  /** Hands the CVV over; `done` empties the field once it is held. */
  readonly onEnter: (cvv: string, done: () => void) => void;
}) {
  const { cardName, held, onEnter } = props;
  const [cvv, setCvv] = useState('');
  return (
    <form
      className="gv-row-wrap"
      style={{ width: '100%' }}
      onSubmit={(e) => {
        e.preventDefault();
        if (cvv.length >= 3) onEnter(cvv, () => setCvv(''));
      }}
    >
      <span className={held ? 'gv-pill gv-pill-ok' : 'gv-pill'}>{held ? 'CVV held for the next purchase' : 'No CVV held'}</span>
      <input
        className="gv-input"
        type="password"
        inputMode="numeric"
        autoComplete="off"
        style={{ width: 80 }}
        placeholder="CVV"
        aria-label={`CVV of ${cardName}`}
        maxLength={4}
        value={cvv}
        onChange={(e) => setCvv(e.target.value.replace(/\D/g, '').slice(0, 4))}
      />
      <button type="submit" className="gv-btn" disabled={cvv.length < 3}>{held ? 'Replace CVV' : 'Hold CVV'}</button>
    </form>
  );
}
