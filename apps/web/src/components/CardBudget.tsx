/** What was spent with a card today and this month, and all that was bought with it. */
import { useState } from 'react';
import { cardPurchaseAmount, readCardPurchases, spendingText, type CardPurchase, type CardSpending, type GoodVibesClient } from '@goodvibes/client-runtime';
import { useListReading } from '../lib/use-readings.ts';
import { LoadMore } from './LoadMore.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

export function CardBudget({ client, changes, profileId, label, onClose }: {
  readonly client: GoodVibesClient | null;
  /** Another number whenever something was bought or a purchase changed. */
  readonly changes: number;
  readonly profileId: string;
  readonly label: string;
  readonly onClose: () => void;
}) {
  const [spent, setSpent] = useState<CardSpending>();
  const { list: purchases, reading, load } = useListReading<CardPurchase, CardSpending>(client, client !== null, changes, async (call, page) => {
    const read = await readCardPurchases(call, profileId, page);
    setSpent(read.about);
    return read;
  }, true);

  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <strong>Budget of {label}</strong>
        <button type="button" className="gv-btn" onClick={onClose}>Close</button>
      </div>
      <LoadStatusLine reading={reading} what="The purchases with this card" onLoad={load} />
      {spent && (
        <div className="gv-muted" style={{ fontSize: 12 }}>
          {spendingText(spent)}
          {purchases.total > 0 && ` · ${purchases.total === 1 ? '1 purchase' : `${purchases.total} purchases`}`}
        </div>
      )}
      {spent && purchases.total === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>Nothing was bought with it yet.</div>}
      <div className="gv-long-list" style={{ maxHeight: 300 }}>
        {purchases.items.map((r) => (
          <div key={r.id} className="gv-row-between" data-row={r.id} style={{ fontSize: 12 }}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              {r.merchant}{r.unconfirmed ? ' (not confirmed)' : ''} <span className="gv-muted">{new Date(r.createdAt).toLocaleDateString()}</span>
            </span>
            <span>{cardPurchaseAmount(r)}</span>
          </div>
        ))}
        <LoadMore shown={purchases.items.length} hasMore={purchases.hasMore} onMore={purchases.loadMore} />
      </div>
    </div>
  );
}
