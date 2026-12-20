-- Zondus Pay schema. Safe to run many times (everything is IF NOT EXISTS).
-- All money is stored as whole kobo (1 naira = 100 kobo) in BIGINT. Never floats.

CREATE TABLE IF NOT EXISTS users (
  id          BIGSERIAL PRIMARY KEY,
  email       TEXT NOT NULL UNIQUE,
  full_name   TEXT NOT NULL,
  pass_hash   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One wallet account per user, plus one system account (FUNDING) that money comes from.
CREATE TABLE IF NOT EXISTS accounts (
  id           BIGSERIAL PRIMARY KEY,
  user_id      BIGINT UNIQUE REFERENCES users(id),
  kind         TEXT NOT NULL CHECK (kind IN ('wallet','system')),
  name         TEXT NOT NULL,
  balance_kobo BIGINT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT wallet_not_negative CHECK (kind = 'system' OR balance_kobo >= 0),
  CONSTRAINT wallet_has_user     CHECK (kind = 'system' OR user_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_system_account_per_name ON accounts (name) WHERE kind = 'system';

CREATE TABLE IF NOT EXISTS transactions (
  id                BIGSERIAL PRIMARY KEY,
  public_id         UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  kind              TEXT NOT NULL CHECK (kind IN ('deposit','transfer')),
  status            TEXT NOT NULL CHECK (status IN ('pending','success','failed')),
  amount_kobo       BIGINT NOT NULL CHECK (amount_kobo > 0),
  from_account_id   BIGINT NOT NULL REFERENCES accounts(id),
  to_account_id     BIGINT NOT NULL REFERENCES accounts(id),
  initiator_user_id BIGINT NOT NULL REFERENCES users(id),
  reference         TEXT UNIQUE,
  idempotency_key   TEXT,
  request_hash      TEXT,
  narration         TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at      TIMESTAMPTZ
);
-- The same user can never use the same Idempotency-Key twice. The database enforces it.
CREATE UNIQUE INDEX IF NOT EXISTS txn_idempotency
  ON transactions (initiator_user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Double entry: every transaction writes entries that add up to exactly zero.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id          BIGSERIAL PRIMARY KEY,
  txn_id      BIGINT NOT NULL REFERENCES transactions(id),
  account_id  BIGINT NOT NULL REFERENCES accounts(id),
  amount_kobo BIGINT NOT NULL CHECK (amount_kobo <> 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS entries_by_account ON ledger_entries (account_id, id DESC);
CREATE INDEX IF NOT EXISTS entries_by_txn     ON ledger_entries (txn_id);

-- The ledger is append-only: nobody can edit or delete a past entry.
CREATE OR REPLACE FUNCTION forbid_ledger_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS ledger_append_only ON ledger_entries;
CREATE TRIGGER ledger_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_ledger_change();

-- A log of every webhook we receive, what we did with it.
CREATE TABLE IF NOT EXISTS webhook_log (
  id          BIGSERIAL PRIMARY KEY,
  event_id    TEXT,
  reference   TEXT,
  outcome     TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
