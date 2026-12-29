import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_PAYMENTS_VAULT_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_payment_profiles (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    brand TEXT NOT NULL,
    last4 TEXT NOT NULL,
    exp_month INTEGER NOT NULL,
    exp_year INTEGER NOT NULL,
    spend_limit_usd REAL NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_payment_ledger (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    merchant TEXT NOT NULL,
    amount_usd REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'USD',
    amount_minor INTEGER,
    fx_rate_to_usd REAL,
    note TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_payment_ledger_profile ON mod_payment_ledger(profile_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS mod_shipping_addresses (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    recipient TEXT NOT NULL,
    street TEXT NOT NULL,
    city TEXT NOT NULL,
    region TEXT NOT NULL,
    postal_code TEXT NOT NULL,
    country TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_standing_merchants (
    id TEXT PRIMARY KEY,
    merchant_pattern TEXT NOT NULL,
    max_amount_usd REAL NOT NULL,
    profile_id TEXT NOT NULL
  );
`;

// An order counts from the moment it is sent to the shop. `unconfirmed` stays 1 until the shop's answer shows that it
// went through; `window_id` names the purchase window it belongs to.
const MOD_PAYMENTS_VAULT_V2_DDL = `
  ALTER TABLE mod_payment_ledger ADD COLUMN window_id TEXT;
  ALTER TABLE mod_payment_ledger ADD COLUMN unconfirmed INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS idx_payment_ledger_window ON mod_payment_ledger(window_id) WHERE window_id IS NOT NULL;
`;

// Orders that were sent with an unclear answer before this version: they were held back only until the next restart.
const COUNT_SUBMITTED_ORDERS_SQL = `
  INSERT INTO mod_payment_ledger
    (id, profile_id, merchant, amount_usd, currency, amount_minor, fx_rate_to_usd, note, created_at, window_id, unconfirmed)
  SELECT 'pur_' || w.id, w.profile_id, w.merchant_name, w.amount_usd, w.currency, w.total_minor, w.fx_rate_to_usd,
         'Window ' || w.id || ': ' || w.summary,
         COALESCE((SELECT MAX(j.created_at) FROM mod_payment_checkout_journal j
                   WHERE j.window_id = w.id AND j.phase = 'state:submitted'), w.created_at),
         w.id, 1
  FROM mod_payment_windows w
  WHERE w.state = 'submitted';
`;

// The rates the European Central Bank published last, with their day. `read_at` is when they were asked for.
const MOD_PAYMENTS_VAULT_V3_DDL = `
  CREATE TABLE IF NOT EXISTS mod_payment_exchange_rates (
    currency TEXT PRIMARY KEY,
    to_usd REAL NOT NULL,
    rate_day TEXT NOT NULL,
    read_at INTEGER NOT NULL
  );
`;

export const MOD_PAYMENTS_VAULT_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_payments_vault_v1_baseline',
    checksumSource: `${MOD_PAYMENTS_VAULT_V1_DDL}\n-- additive-v1:currency,amount_minor,fx_rate_to_usd`,
    up(db: Database): void {
      runStatements(db, MOD_PAYMENTS_VAULT_V1_DDL);
      const cols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_payment_ledger)').all().map((c) => c.name),
      );
      if (!cols.has('currency')) {
        db.exec("ALTER TABLE mod_payment_ledger ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD'");
      }
      if (!cols.has('amount_minor')) {
        db.exec('ALTER TABLE mod_payment_ledger ADD COLUMN amount_minor INTEGER');
      }
      if (!cols.has('fx_rate_to_usd')) {
        db.exec('ALTER TABLE mod_payment_ledger ADD COLUMN fx_rate_to_usd REAL');
      }
    },
  },
  {
    version: 2,
    name: 'mod_payments_vault_v2_unconfirmed_purchases',
    checksumSource: `${MOD_PAYMENTS_VAULT_V2_DDL}\n${COUNT_SUBMITTED_ORDERS_SQL}`,
    up(db: Database): void {
      runStatements(db, MOD_PAYMENTS_VAULT_V2_DDL);
      const hasWindows = db.query<{ found: number }, []>(
        "SELECT COUNT(*) AS found FROM sqlite_master WHERE type = 'table' AND name IN ('mod_payment_windows', 'mod_payment_checkout_journal')",
      ).get()?.found === 2;
      if (hasWindows) runStatements(db, COUNT_SUBMITTED_ORDERS_SQL);
    },
  },
  {
    version: 3,
    name: 'mod_payments_vault_v3_exchange_rates',
    checksumSource: MOD_PAYMENTS_VAULT_V3_DDL,
    up(db: Database): void {
      runStatements(db, MOD_PAYMENTS_VAULT_V3_DDL);
    },
  },
];

const MOD_PAYMENTS_CHECKOUT_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_payment_windows (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    merchant_name TEXT NOT NULL,
    merchant_domain TEXT NOT NULL,
    summary TEXT NOT NULL,
    total_minor INTEGER NOT NULL,
    currency TEXT NOT NULL,
    amount_usd REAL NOT NULL DEFAULT 0,
    fx_rate_to_usd REAL,
    verification_id TEXT,
    shipping_address_id TEXT,
    standing_rule_id TEXT,
    exposed_session INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    resolved_at INTEGER,
    resolution_note TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_payment_windows_session ON mod_payment_windows(session_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS mod_payment_checkout_journal (
    id TEXT PRIMARY KEY,
    window_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    detail TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_payment_journal_window ON mod_payment_checkout_journal(window_id, created_at ASC);
  CREATE TABLE IF NOT EXISTS mod_payment_verifications (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    merchant_domain TEXT NOT NULL,
    merchant_name TEXT NOT NULL,
    total_minor INTEGER,
    currency TEXT NOT NULL,
    item_digest TEXT,
    approved INTEGER NOT NULL,
    shipping_address_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER
  );
`;

// `agent_waits` is 1 when the agent asked the user about the purchase and goes on once it is decided. `buys_at` is when
// it may be bought without an answer; empty when only the user's confirmation counts. The decision model's checks of
// checkouts no longer decide about a purchase, so the table that held them for a quarter of an hour goes.
const MOD_PAYMENTS_CHECKOUT_V2_DDL = `
  ALTER TABLE mod_payment_windows ADD COLUMN agent_waits INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE mod_payment_windows ADD COLUMN buys_at INTEGER;
  DROP TABLE IF EXISTS mod_payment_verifications;
`;

// What became of a purchase is shown in both apps, so it is said in plain words now.
const PLAIN_NOTES: readonly (readonly [string, string])[] = [
  ['Approved %', 'The user confirmed it.'],
  ['Declined %', 'The user declined it.'],
  ['Auto-approved under standing merchant rule %', 'The user\'s rule for the shop allowed it.'],
  ['Cancelled', 'It was cancelled.'],
  ['Session deleted', 'The session it belonged to was deleted.'],
  ['Payment profile deleted', 'The card was deleted.'],
  ['Owner aborted %', 'The user stopped it when the bank asked.'],
  ['Owner confirmed external %', 'The user confirmed it with the bank.'],
  ['Owner supplied one-time %', 'The user gave the CVV.'],
  ['The user gave the CVV; %', 'The user gave the CVV.'],
  ['Purchase window expired', 'It was not ordered in time.'],
  ['Expired during boot %', 'It was not ordered in time.'],
  ['Filling payment fields %', 'The card is being filled in.'],
  ['Card fill error; %', 'The card could not be filled in. The agent can try again.'],
  ['Filled: %', 'The card is filled in. The order was not sent yet.'],
  ['Submitting order %', 'The order was sent. The shop has not answered yet.'],
  ['Submit refused; %', 'The order was not sent. The agent can try again.'],
  ['Daemon restarted while %', 'The order was sent, but GoodVibes ended before the shop answered.'],
  ['Merchant reported payment failure: %', 'The shop did not take the payment.'],
  ['Removed: %', 'The order was not placed.'],
  ['Order confirmation detected %', 'The shop confirmed the order.'],
  ['Post-submit page classified as "confirmed"%', 'The shop confirmed the order.'],
  ['Bank/3DS %', 'The bank wants the user to confirm the payment.'],
  ['Post-submit page classified as "verification_required"%', 'The bank wants the user to confirm the payment.'],
];

// An order that was sent when GoodVibes ended could be neither confirmed nor bought again after that. It is open until
// somebody has looked in the shop.
const REOPEN_CUT_OFF_ORDERS_SQL = `
  UPDATE mod_payment_windows SET state = 'submitted', resolved_at = NULL
  WHERE state = 'aborted_on_boot' AND id IN (SELECT window_id FROM mod_payment_ledger WHERE unconfirmed = 1);
`;

// `card_goes_to` has the payment services or other hosts of the shop that may take the card, as the question before the
// purchase names them, with a space between two; `card_went_to` is the one that got it. Empty when the shop's page itself
// takes the card, or when it wasn't known yet.
const MOD_PAYMENTS_CHECKOUT_V4_DDL = `
  ALTER TABLE mod_payment_windows ADD COLUMN card_goes_to TEXT;
  ALTER TABLE mod_payment_windows ADD COLUMN card_went_to TEXT;
`;

const WINDOW_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['amount_usd', 'REAL NOT NULL DEFAULT 0'],
  ['fx_rate_to_usd', 'REAL'],
  ['verification_id', 'TEXT'],
  ['shipping_address_id', 'TEXT'],
  ['standing_rule_id', 'TEXT'],
  ['exposed_session', 'INTEGER NOT NULL DEFAULT 0'],
];

export const MOD_PAYMENTS_CHECKOUT_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_payments_checkout_v1_baseline',
    checksumSource: `${MOD_PAYMENTS_CHECKOUT_V1_DDL}\n-- additive-v1:mod_payment_windows,mod_payment_verifications`,
    up(db: Database): void {
      runStatements(db, MOD_PAYMENTS_CHECKOUT_V1_DDL);
      const cols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_payment_windows)').all().map((c) => c.name),
      );
      for (const [name, ddl] of WINDOW_ADDITIVE_COLS) {
        if (!cols.has(name)) db.exec(`ALTER TABLE mod_payment_windows ADD COLUMN ${name} ${ddl}`);
      }
      const verCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_payment_verifications)').all().map((c) => c.name),
      );
      if (!verCols.has('consumed_at')) {
        db.exec('ALTER TABLE mod_payment_verifications ADD COLUMN consumed_at INTEGER');
      }
      if (!verCols.has('session_id')) {
        db.exec('ALTER TABLE mod_payment_verifications ADD COLUMN session_id TEXT');
      }
      if (!verCols.has('item_digest')) {
        db.exec('ALTER TABLE mod_payment_verifications ADD COLUMN item_digest TEXT');
      }
    },
  },
  {
    version: 2,
    name: 'mod_payments_checkout_v2_waiting_for_an_answer',
    checksumSource: MOD_PAYMENTS_CHECKOUT_V2_DDL,
    up(db: Database): void {
      runStatements(db, MOD_PAYMENTS_CHECKOUT_V2_DDL);
    },
  },
  {
    version: 3,
    name: 'mod_payments_checkout_v3_open_orders_and_plain_notes',
    checksumSource: `${REOPEN_CUT_OFF_ORDERS_SQL}\n${JSON.stringify(PLAIN_NOTES)}`,
    up(db: Database): void {
      const countsOpenOrders = db.query<{ name: string }, []>('PRAGMA table_info(mod_payment_ledger)').all().some(({ name }) => name === 'unconfirmed');
      if (countsOpenOrders) runStatements(db, REOPEN_CUT_OFF_ORDERS_SQL);
      for (const [pattern, note] of PLAIN_NOTES) {
        db.query('UPDATE mod_payment_windows SET resolution_note = ? WHERE resolution_note LIKE ?').run(note, pattern);
      }
    },
  },
  {
    version: 4,
    name: 'mod_payments_checkout_v4_who_gets_the_card',
    checksumSource: MOD_PAYMENTS_CHECKOUT_V4_DDL,
    up(db: Database): void {
      runStatements(db, MOD_PAYMENTS_CHECKOUT_V4_DDL);
    },
  },
];
