/** Says why a link isn't open yet, once that takes a moment. */
import { useEffect, useState } from 'react';
import { OPENS_LATER } from '../lib/share-link-state.ts';

const AFTER_MS = 1_000;

export function ShareLinkPending({ why = OPENS_LATER, onCancel }: {
  readonly why?: string | undefined;
  readonly onCancel?: (() => void) | undefined;
}) {
  const [isLate, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!isLate) return null;
  return (
    <div className="gv-banner gv-row-between" role="status" style={{ gap: 8, padding: '6px 12px', fontSize: 12 }}>
      <span>{why}</span>
      {onCancel && <button type="button" className="gv-btn" onClick={onCancel}>Cancel</button>}
    </div>
  );
}
