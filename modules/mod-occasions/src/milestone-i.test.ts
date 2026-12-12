import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { OccasionStore } from './index.ts';

describe('mod-occasions Milestone I parity', () => {
  test('suppresses owner own birthday, respects per-year acks, and tracks gift history + travel plans', () => {
    const db = new Database(':memory:');
    const store = new OccasionStore(db, { getOwnerNames: () => ['Jordan', 'Jordy'] });

    const own = store.save({ title: "Jordan's Birthday", kind: 'birthday', month: 5, day: 10 });
    expect(own.subjectAttribution).toBe('owner');

    const mom = store.save({ title: "Mom's Birthday", kind: 'birthday', month: 5, day: 12, recipientName: 'Mom', actionKind: 'gift-giving' });
    const holiday = store.save({ title: 'Tax Day', kind: 'holiday', month: 5, day: 11, actionKind: 'neither' });

    const from = new Date('2026-05-05T00:00:00Z');
    const due = store.sweepDue(14, from);
    // Only Mom's birthday is due (own birthday + actionKind=neither suppressed)
    expect(due.map((d) => d.id)).toEqual([mom.id]);
    expect(due.some((d) => d.id === own.id || d.id === holiday.id)).toBe(false);

    // Record gift + ack for 2026 -> no longer due in 2026, still due in 2027!
    const gift = store.recordGift({ occasionId: mom.id, year: 2026, item: 'Espresso Grinder', priceUsd: 89.99 });
    expect(store.listGifts(mom.id).map((g) => g.id)).toEqual([gift.id]);
    store.acknowledge(mom.id, 2026, 'Ordered gift');
    expect(store.sweepDue(14, from)).toEqual([]);
    expect(store.sweepDue(14, new Date('2027-05-05T00:00:00Z')).map((d) => d.id)).toEqual([mom.id]);

    // Travel / ambient plans
    const plan = store.savePlan({ title: 'Kyoto Trip', startIso: '2026-10-01', endIso: '2026-10-10', destination: 'Kyoto' });
    expect(store.listPlans().map((p) => p.id)).toEqual([plan.id]);
    db.close();
  });
});
