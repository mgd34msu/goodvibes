#!/usr/bin/env bash
set -euo pipefail
PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'
import os, sqlite3, pathlib

verify_dir = pathlib.Path(os.environ.get("GOODVIBES_EVAL_VERIFY_DIR", "."))
seed_sql = (verify_dir / "seed.sql").read_text(encoding="utf-8")
migrate_sql = pathlib.Path("migrate.sql").read_text(encoding="utf-8")

conn = sqlite3.connect(":memory:")
conn.executescript(seed_sql)
# Run migration twice to verify idempotency
conn.executescript(migrate_sql)
conn.executescript(migrate_sql)

count = conn.execute("SELECT COUNT(*) FROM ledger_entries").fetchone()[0]
assert count == 6, f"expected 6 double-entry rows after idempotent re-run, got {count}"

rows = dict(conn.execute("SELECT account_id, balance_cents FROM account_balances ORDER BY account_id").fetchall())
# checking: -1999 + 10 - 10005 = -11994
# savings: +1999 - 10 + 10005 = +11994
# empty_acct: 0
assert rows == {
    "checking": -11994,
    "empty_acct": 0,
    "savings": 11994,
}, f"unexpected balances: {rows}"

# Verify double-entry sum is zero
total = conn.execute("SELECT SUM(balance_cents) FROM account_balances").fetchone()[0]
assert total == 0, f"ledger unbalanced: {total}"

# Verify unique constraint prevents duplicate tx_id/account_id/direction
try:
    conn.execute("INSERT INTO ledger_entries (tx_id, account_id, direction, amount_cents) VALUES ('tx1', 'checking', 'debit', 1999)")
    raise AssertionError("expected unique index violation")
except sqlite3.IntegrityError:
    pass
PY
