/** What was spent with a card today and this month, and all that was bought with it. */
import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { usePagedList } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';

interface CardPurchase {
  readonly id: string;
  readonly merchant: string;
  readonly amountUsd: number;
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

export function CardBudget({ client, profileId, label, onClose, onError }: {
  readonly client: GoodVibesClient | null;
  readonly profileId: string;
  readonly label: string;
  readonly onClose: () => void;
  readonly onError: (err: unknown) => void;
}) {
  const [spent, setSpent] = useState<BudgetPage>();
  const purchases = usePagedList<CardPurchase>(client, async (c, { limit, offset }) => {
    const page = await c.call<BudgetPage>('payments.budgetStatus', { profileId, limit, offset });
    setSpent(page);
    return { items: page.recent, total: page.total ?? page.recent.length };
  }, onError);
  useEffect(() => {
    purchases.reload().catch(onError);
  }, [client, profileId]);

  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <strong>Budget Status: {label}</strong>
        <button type="button" className="gv-btn" onClick={onClose}>Close</button>
      </div>
      {!spent && <div className="gv-muted" style={{ fontSize: 12 }} role="status">Loading…</div>}
      {spent && (
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Daily spent: ${spent.dailySpentUsd.toFixed(2)} · Monthly spent: ${spent.monthlySpentUsd.toFixed(2)}
          {purchases.total > 0 && ` · ${purchases.total === 1 ? '1 purchase' : `${purchases.total} purchases`}`}
        </div>
      )}
      {spent && purchases.total === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>No recorded purchases yet.</div>}
      <div className="gv-long-list" style={{ maxHeight: 300 }}>
        {purchases.items.map((r) => (
          <div key={r.id} className="gv-row-between" style={{ fontSize: 12 }}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              {r.merchant}{r.unconfirmed ? ' (not confirmed)' : ''} <span className="gv-muted">{new Date(r.createdAt).toLocaleDateString()}</span>
            </span>
            <span>${r.amountUsd.toFixed(2)}</span>
          </div>
        ))}
        <ListEnd shown={purchases.items.length} hasMore={purchases.hasMore} onMore={purchases.loadMore} />
      </div>
    </div>
  );
}
