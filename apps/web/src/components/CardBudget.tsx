/** What was spent with a card today and this month, and all that was bought with it. */
import { useState } from 'react';
import { purchaseAmount, type GoodVibesClient } from '@goodvibes/client-runtime';
import { useListReading } from '../lib/readings.ts';
import { ListEnd } from './ListEnd.tsx';
import { ReadingLine } from './ReadingLine.tsx';

interface CardPurchase {
  readonly id: string;
  readonly merchant: string;
  readonly amountUsd: number;
  readonly currency?: string | undefined;
  /** The total in that currency. Missing for one that was entered in dollars. */
  readonly amountMinor?: number | undefined;
  readonly fxRateToUsd?: number | undefined;
  readonly createdAt: number;
  readonly unconfirmed?: boolean | undefined;
}

interface BudgetPage {
  readonly dailySpentUsd: number;
  readonly monthlySpentUsd: number;
  readonly recent: readonly CardPurchase[];
  /** Missing from a service up to 4.4.0, which gives the newest 25. */
  readonly total?: number | undefined;
}

function amountOf({ amountUsd, currency = 'USD', amountMinor, fxRateToUsd }: CardPurchase): string {
  if (currency === 'USD' || amountMinor === undefined) return `$${amountUsd.toFixed(2)}`;
  const amount = purchaseAmount({ totalMinor: amountMinor, currency, amountUsd, fxRateToUsd });
  return fxRateToUsd === undefined ? `${amount} (not counted, no exchange rate)` : amount;
}

export function CardBudget({ client, changes, profileId, label, onClose }: {
  readonly client: GoodVibesClient | null;
  /** Another number whenever something was bought or a purchase changed. */
  readonly changes: number;
  readonly profileId: string;
  readonly label: string;
  readonly onClose: () => void;
}) {
  const [spent, setSpent] = useState<BudgetPage>();
  const { list: purchases, reading, load } = useListReading<CardPurchase>(client, client !== null, changes, async (call, { limit, offset }) => {
    const page = await call('payments.budgetStatus', { profileId, limit, offset }) as BudgetPage;
    setSpent(page);
    return { items: page.recent, total: page.total ?? page.recent.length };
  }, true);

  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <strong>Budget of {label}</strong>
        <button type="button" className="gv-btn" onClick={onClose}>Close</button>
      </div>
      <ReadingLine reading={reading} what="The purchases with this card" onLoad={load} />
      {spent && (
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Spent today: ${spent.dailySpentUsd.toFixed(2)} · this month: ${spent.monthlySpentUsd.toFixed(2)}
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
            <span>{amountOf(r)}</span>
          </div>
        ))}
        <ListEnd shown={purchases.items.length} hasMore={purchases.hasMore} onMore={purchases.loadMore} />
      </div>
    </div>
  );
}
