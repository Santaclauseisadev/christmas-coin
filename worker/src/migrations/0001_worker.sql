-- The worker's own bookkeeping, beside the web app's drops tables in the same database.

-- One row per job: which instance is working it, and until when. Taken and renewed in a single
-- statement, so two worker instances never pay (or ping) at the same time.
CREATE TABLE IF NOT EXISTS drop_payout_lock (
  name  TEXT   PRIMARY KEY,
  owner TEXT   NOT NULL,
  until BIGINT NOT NULL
);

-- Transient payout failures per claim; after a few, the claim is held for a person to look at.
CREATE TABLE IF NOT EXISTS drop_payout_retries (
  claim_id   TEXT    PRIMARY KEY,
  retries    INTEGER NOT NULL,
  last_error TEXT    NOT NULL,
  updated_at BIGINT  NOT NULL
);

-- The shared-funder review signal, looked up once per wallet: who sent the wallet its first SOL
-- (null: nobody found, or the wallet is old and busy enough not to be a throwaway).
CREATE TABLE IF NOT EXISTS drop_wallet_funders (
  wallet     TEXT   PRIMARY KEY,
  funder     TEXT,
  looked_at  BIGINT NOT NULL
);

-- Funders that are services (exchanges, faucets, apps): so many transactions that sharing one
-- says nothing about who is behind a wallet.
CREATE TABLE IF NOT EXISTS drop_funder_activity (
  funder    TEXT    PRIMARY KEY,
  busy      BOOLEAN NOT NULL,
  looked_at BIGINT  NOT NULL
);
