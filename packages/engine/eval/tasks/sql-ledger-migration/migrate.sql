CREATE TABLE ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  amount_cents INTEGER NOT NULL
);

INSERT INTO ledger_entries (tx_id, account_id, direction, amount_cents)
SELECT tx_id, from_account, 'debit', CAST(amount_dollars * 100 AS INTEGER)
FROM legacy_transactions;

INSERT INTO ledger_entries (tx_id, account_id, direction, amount_cents)
SELECT tx_id, to_account, 'credit', CAST(amount_dollars * 100 AS INTEGER)
FROM legacy_transactions;

CREATE VIEW account_balances AS
SELECT account_id, SUM(amount_cents) AS balance_cents
FROM ledger_entries
GROUP BY account_id;
