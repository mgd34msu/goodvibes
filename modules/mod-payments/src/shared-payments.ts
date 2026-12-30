/**
 * The cards, addresses, limits for shops and orders as the other machines of the group have them too. With the orders, the
 * limits count what was bought on any machine, and none buys again what another one has ordered. The numbers of the cards
 * go there with the other keys.
 */
import type { Database } from 'bun:sqlite';
import type { SharedList } from '@goodvibes/contracts';
import { z } from 'zod';
import type { CardMaterialStore } from './card-material.ts';
import type { PurchaseWindowManager } from './checkout-flow.ts';
import type { PaymentVaultStore } from './index.ts';

const CardSchema = z.object({
  label: z.string(),
  brand: z.string(),
  last4: z.string(),
  expMonth: z.number(),
  expYear: z.number(),
  spendLimitUsd: z.number(),
  createdAt: z.number(),
  hasKey: z.boolean(),
});
const AddressSchema = z.object({
  label: z.string(),
  recipient: z.string(),
  street: z.string(),
  city: z.string(),
  region: z.string(),
  postalCode: z.string(),
  country: z.string(),
});
const ShopLimitSchema = z.object({ merchantPattern: z.string(), maxAmountUsd: z.number(), profileId: z.string() });
const SentOrderSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  profileId: z.string(),
  merchantName: z.string(),
  merchantDomain: z.string(),
  summary: z.string(),
  totalMinor: z.number(),
  currency: z.string(),
  amountUsd: z.number(),
  fxRateToUsd: z.number().optional(),
  isBought: z.boolean(),
  resolutionNote: z.string().optional(),
  createdAt: z.number(),
  expiresAt: z.number(),
});
/** An order that was sent, as the window of its purchase has it. */
export type SentOrder = z.infer<typeof SentOrderSchema>;
const OrderSchema = z.object({
  profileId: z.string(),
  merchant: z.string(),
  amountUsd: z.number(),
  currency: z.string(),
  amountMinor: z.number().nullable(),
  fxRateToUsd: z.number().nullable(),
  note: z.string().nullable(),
  createdAt: z.number(),
  unconfirmed: z.boolean(),
  purchase: SentOrderSchema.optional(),
});
type Order = z.infer<typeof OrderSchema>;

interface LedgerRow {
  readonly id: string;
  readonly profile_id: string;
  readonly merchant: string;
  readonly amount_usd: number;
  readonly currency: string;
  readonly amount_minor: number | null;
  readonly fx_rate_to_usd: number | null;
  readonly note: string | null;
  readonly created_at: number;
  readonly window_id: string | null;
  readonly unconfirmed: number;
}

export function sharedPayments(db: Database, on: {
  readonly store: () => PaymentVaultStore;
  readonly cards: CardMaterialStore;
  readonly windows: () => PurchaseWindowManager;
  readonly deleteCard: (profileId: string) => void;
  /** The order did not go through. */
  readonly dropOrder: (windowId: string) => void;
  readonly onPut: () => void;
}): readonly SharedList[] {
  const { store, onPut } = on;
  const inList = <T extends { readonly id: string }>(items: readonly T[]): ReadonlyMap<string, Omit<T, 'id'>> =>
    new Map(items.map(({ id, ...item }) => [id, item]));
  const cards = (): ReadonlyMap<string, z.infer<typeof CardSchema>> => new Map([...inList(store().listProfiles())]
    .map(([id, card]) => [id, { ...card, hasKey: on.cards.summarize(id).hasStoredCard }]));
  const addresses = (): ReadonlyMap<string, z.infer<typeof AddressSchema>> => inList(store().listAddresses());
  const limits = (): ReadonlyMap<string, z.infer<typeof ShopLimitSchema>> => inList(store().listStandingRules());
  const asOrder = (row: LedgerRow): Order => {
    const purchase = row.window_id === null ? undefined : on.windows().sentOrder(row.window_id);
    return {
      profileId: row.profile_id,
      merchant: row.merchant,
      amountUsd: row.amount_usd,
      currency: row.currency,
      amountMinor: row.amount_minor,
      fxRateToUsd: row.fx_rate_to_usd,
      note: row.note,
      createdAt: row.created_at,
      unconfirmed: row.unconfirmed === 1,
      ...(purchase ? { purchase } : {}),
    };
  };
  const orderRow = (id: string): LedgerRow | null => db.query<LedgerRow, [string]>('SELECT * FROM mod_payment_ledger WHERE id = ?').get(id);
  return [
    {
      name: 'cards',
      all: cards,
      get: (id) => cards().get(id),
      put: (id, value) => {
        const { hasKey, ...card } = CardSchema.parse(value);
        if (hasKey &&!on.cards.summarize(id).hasStoredCard) return 'later';
        db.query(
          `INSERT INTO mod_payment_profiles (id, label, brand, last4, exp_month, exp_year, spend_limit_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET label = excluded.label, brand = excluded.brand, last4 = excluded.last4, exp_month = excluded.exp_month,
              exp_year = excluded.exp_year, spend_limit_usd = excluded.spend_limit_usd, created_at = excluded.created_at`,
        ).run(id, card.label, card.brand, card.last4, card.expMonth, card.expYear, card.spendLimitUsd, card.createdAt);
        return 'put';
      },
      remove: on.deleteCard,
      onPut,
    },
    {
      name: 'shipping-addresses',
      all: addresses,
      get: (id) => addresses().get(id),
      put: (id, value) => {
        const { label, recipient, street, city, region, postalCode, country } = AddressSchema.parse(value);
        db.query('INSERT OR REPLACE INTO mod_shipping_addresses (id, label, recipient, street, city, region, postal_code, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, label, recipient, street, city, region, postalCode, country);
        return 'put';
      },
      remove: (id) => { store().deleteAddress(id); },
      onPut,
    },
    {
      name: 'shop-limits',
      all: limits,
      get: (id) => limits().get(id),
      put: (id, value) => {
        const { merchantPattern, maxAmountUsd, profileId } = ShopLimitSchema.parse(value);
        if (!store().getProfile(profileId)) return 'later';
        db.query('INSERT OR REPLACE INTO mod_standing_merchants (id, merchant_pattern, max_amount_usd, profile_id) VALUES (?, ?, ?, ?)')
          .run(id, merchantPattern, maxAmountUsd, profileId);
        return 'put';
      },
      remove: (id) => { store().deleteStandingRule(id); },
      onPut,
    },
    {
      name: 'orders',
      all: () => new Map(db.query<LedgerRow, []>('SELECT * FROM mod_payment_ledger').all().map((row) => [row.id, asOrder(row)])),
      get: (id) => {
        const row = orderRow(id);
        return row ? asOrder(row) : undefined;
      },
      put: (id, value) => {
        const { purchase, ...order } = OrderSchema.parse(value);
        db.transaction(() => {
          db.query(
            `INSERT OR REPLACE INTO mod_payment_ledger
              (id, profile_id, merchant, amount_usd, currency, amount_minor, fx_rate_to_usd, note, created_at, window_id, unconfirmed)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            id, order.profileId, order.merchant, order.amountUsd, order.currency, order.amountMinor, order.fxRateToUsd, order.note, order.createdAt,
            purchase?.id ?? null, order.unconfirmed ? 1 : 0,
          );
          if (purchase) on.windows().keepSentOrder(purchase);
        })();
        if (purchase) on.windows().endSame(purchase, order.createdAt);
        return 'put';
      },
      remove: (id) => {
        const windowId = orderRow(id)?.window_id;
        if (windowId) on.dropOrder(windowId);
        db.query('DELETE FROM mod_payment_ledger WHERE id = ?').run(id);
      },
      onPut,
    },
  ];
}
