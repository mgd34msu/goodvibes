import { isCurrentExpiry, type CardExpiry } from '@goodvibes/client-runtime';

/** The expiry date as it stands on the card. */
export function CardExpiryFields(props: {
  readonly value: CardExpiry;
  readonly onChange: (value: CardExpiry) => void;
  readonly cardName: string;
}) {
  const { value, onChange, cardName } = props;
  const thisYear = new Date().getFullYear();
  const years = Array.from({ length: 21 }, (_, i) => thisYear + i);
  if (value.expYear > 0 && !years.includes(value.expYear)) years.unshift(value.expYear);
  return (
    <>
      <div className="gv-row" data-secret>
        <select
          className="gv-input"
          aria-label={`Expiry month of ${cardName}`}
          value={value.expMonth || ''}
          onChange={(e) => onChange({ ...value, expMonth: Number(e.target.value) })}
        >
          <option value="">Expiry month</option>
          {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => <option key={m} value={m}>{String(m).padStart(2, '0')}</option>)}
        </select>
        <select
          className="gv-input"
          aria-label={`Expiry year of ${cardName}`}
          value={value.expYear || ''}
          onChange={(e) => onChange({ ...value, expYear: Number(e.target.value) })}
        >
          <option value="">Expiry year</option>
          {years.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
      </div>
      {value.expMonth > 0 && value.expYear > 0 && !isCurrentExpiry(value) && (
        <div className="gv-muted" style={{ fontSize: 12 }}>This date has passed.</div>
      )}
    </>
  );
}
