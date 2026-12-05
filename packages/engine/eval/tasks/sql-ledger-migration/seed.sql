CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE legacy_transactions (
  tx_id TEXT PRIMARY KEY,
  from_account TEXT NOT NULL,
  to_account TEXT NOT NULL,
  amount_dollars REAL NOT NULL
);

INSERT INTO accounts (id, name) VALUES
  ('checking', 'Checking'),
  ('savings', 'Savings'),
  ('empty_acct', 'Empty');

INSERT INTO legacy_transactions (tx_id, from_account, to_account, amount_dollars) VALUES
  ('tx1', 'checking', 'savings', 19.99),
  ('tx2', 'savings', 'checking', 0.10),
  ('tx3', 'checking', 'savings', 100.05);
