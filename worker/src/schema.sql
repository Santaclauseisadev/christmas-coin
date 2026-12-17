-- The drops tables, as the web app creates them (its DROPS_SCHEMA in web/src/drops/schema.ts).
-- The worker's tests build the database from this file, so a column the worker reads that the site
-- renamed fails a test. Keep it identical to the web app's copy: same statements, same order.
-- Some tables are unused by this app (drop_funding, drop_quotes) and stay so both sides agree.
-- Statements are separated by semicolons (no semicolons inside a statement).

CREATE TABLE IF NOT EXISTS drop_nft (
  group_id text PRIMARY KEY,
  collection text NOT NULL,
  collection_secret text NOT NULL,
  name text NOT NULL,
  image_uri text NOT NULL,
  metadata_uri text NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS drop_conditions (
  group_id text PRIMARY KEY,
  conditions text NOT NULL,
  snapshot_at bigint,
  created_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS drop_eligible (
  group_id text NOT NULL,
  list text NOT NULL,
  wallet text NOT NULL,
  PRIMARY KEY (group_id, list, wallet)
);

CREATE TABLE IF NOT EXISTS drop_funding (
  group_id text PRIMARY KEY,
  claim_sig text NOT NULL,
  buy_sig text,
  lamports text NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS drop_quotes (
  id text PRIMARY KEY,
  creator text NOT NULL,
  tier text NOT NULL,
  request text NOT NULL,
  fee_lamports text NOT NULL,
  sol_usd_e8 text NOT NULL,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS drops (
  id text PRIMARY KEY,
  group_id text NOT NULL,
  place integer NOT NULL,
  pubkey text NOT NULL UNIQUE,
  creator text NOT NULL,
  mint text NOT NULL,
  token_program text NOT NULL,
  tier text NOT NULL,
  type text NOT NULL,
  code_kind text,
  title text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  radius_m integer NOT NULL,
  country text NOT NULL,
  amount_per_claim text NOT NULL,
  claim_limit integer NOT NULL,
  opens_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  allow_x_multi boolean NOT NULL,
  rotating_secret text,
  buffer_per_claim text NOT NULL,
  status text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS drops_creator ON drops (creator);

CREATE INDEX IF NOT EXISTS drops_mint ON drops (mint);

ALTER TABLE drops ADD COLUMN IF NOT EXISTS image_url text;

ALTER TABLE drops ADD COLUMN IF NOT EXISTS asset integer NOT NULL DEFAULT 0;

ALTER TABLE drops ADD COLUMN IF NOT EXISTS chain text NOT NULL DEFAULT 'solana';

CREATE INDEX IF NOT EXISTS drops_group ON drops (group_id);

CREATE INDEX IF NOT EXISTS drops_live ON drops (status, expires_at);

CREATE TABLE IF NOT EXISTS drop_codes (
  drop_id text NOT NULL,
  code_hash text NOT NULL,
  created_at bigint NOT NULL,
  used_at bigint,
  claim_id text,
  PRIMARY KEY (drop_id, code_hash)
);

CREATE TABLE IF NOT EXISTS drop_claims (
  id text PRIMARY KEY,
  drop_id text NOT NULL,
  group_id text NOT NULL,
  wallet text NOT NULL,
  x_account text,
  device text NOT NULL,
  status text NOT NULL,
  reason text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  paid_sig text,
  network text,
  coarse_lat double precision,
  coarse_lng double precision
);

CREATE UNIQUE INDEX IF NOT EXISTS drop_claims_wallet_once ON drop_claims (drop_id, wallet) WHERE status <> 'rejected';

CREATE UNIQUE INDEX IF NOT EXISTS drop_claims_device_once ON drop_claims (drop_id, device) WHERE status <> 'rejected';

CREATE UNIQUE INDEX IF NOT EXISTS drop_claims_x_once ON drop_claims (drop_id, x_account) WHERE status <> 'rejected' AND x_account IS NOT NULL;

CREATE INDEX IF NOT EXISTS drop_claims_by_wallet ON drop_claims (wallet, created_at);

CREATE INDEX IF NOT EXISTS drop_claims_by_device ON drop_claims (device, created_at);

CREATE INDEX IF NOT EXISTS drop_claims_by_x ON drop_claims (x_account, created_at) WHERE x_account IS NOT NULL;

CREATE INDEX IF NOT EXISTS drop_claims_by_status ON drop_claims (status, created_at);

CREATE TABLE IF NOT EXISTS drop_attempts (
  id bigserial PRIMARY KEY,
  at bigint NOT NULL,
  drop_id text,
  ip text,
  ip_hash text,
  device text,
  wallet text,
  ok boolean NOT NULL,
  reason text NOT NULL,
  failed boolean NOT NULL,
  gps text,
  ip_country text,
  ip_lat double precision,
  ip_lng double precision,
  ip_asn text,
  inside boolean,
  distance_m double precision,
  distance_band text,
  claim_id text,
  reduced_at bigint
);

CREATE INDEX IF NOT EXISTS drop_attempts_ip ON drop_attempts (ip_hash, at);

CREATE INDEX IF NOT EXISTS drop_attempts_device ON drop_attempts (device, at);

CREATE INDEX IF NOT EXISTS drop_attempts_wallet ON drop_attempts (wallet, at);

CREATE INDEX IF NOT EXISTS drop_attempts_at ON drop_attempts (at) WHERE reduced_at IS NULL;

CREATE TABLE IF NOT EXISTS drop_devices (
  id text PRIMARY KEY,
  public_key text NOT NULL,
  counter bigint NOT NULL,
  transports text NOT NULL,
  created_at bigint NOT NULL,
  last_used_at bigint
);

CREATE TABLE IF NOT EXISTS drop_wallets (
  wallet text PRIMARY KEY,
  first_seen_at bigint NOT NULL,
  first_tx_at bigint
);

CREATE TABLE IF NOT EXISTS drop_nonces (
  nonce text PRIMARY KEY,
  purpose text NOT NULL,
  subject text NOT NULL,
  expires_at bigint NOT NULL
);

ALTER TABLE drop_claims ADD COLUMN IF NOT EXISTS notified_at bigint;

CREATE TABLE IF NOT EXISTS drop_push_subs (
  endpoint text PRIMARY KEY,
  wallet text NOT NULL,
  p256dh text NOT NULL,
  auth text NOT NULL,
  created_at bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS drop_push_subs_wallet ON drop_push_subs (wallet);

-- Sleigh drops: the team's settings, personal spawns paid from a daily pot, and the walk to each.
CREATE TABLE IF NOT EXISTS sleigh_settings (
  id text PRIMARY KEY,
  settings text NOT NULL,
  updated_at bigint NOT NULL,
  updated_by text
);

CREATE TABLE IF NOT EXISTS sleigh_spawns (
  id text PRIMARY KEY,
  wallet text NOT NULL,
  x_account_id text,
  pot_drop_id text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  radius_m integer NOT NULL,
  country text,
  origin_lat double precision NOT NULL,
  origin_lng double precision NOT NULL,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  status text NOT NULL,
  claim_id text,
  updated_at bigint NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS sleigh_spawns_wallet_active ON sleigh_spawns (wallet) WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS sleigh_spawns_x_active ON sleigh_spawns (x_account_id) WHERE status = 'active' AND x_account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS sleigh_spawns_pot ON sleigh_spawns (pot_drop_id, status);

CREATE INDEX IF NOT EXISTS sleigh_spawns_by_wallet ON sleigh_spawns (wallet, created_at);

CREATE INDEX IF NOT EXISTS sleigh_spawns_live ON sleigh_spawns (status, expires_at);

CREATE TABLE IF NOT EXISTS sleigh_trail (
  spawn_id text NOT NULL,
  at bigint NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  accuracy double precision NOT NULL,
  PRIMARY KEY (spawn_id, at)
);

ALTER TABLE drop_claims ADD COLUMN IF NOT EXISTS hold_required text;

ALTER TABLE sleigh_spawns ADD COLUMN IF NOT EXISTS tweet_id text;

ALTER TABLE sleigh_spawns ADD COLUMN IF NOT EXISTS tweet_at bigint;

CREATE UNIQUE INDEX IF NOT EXISTS sleigh_spawns_tweet ON sleigh_spawns (tweet_id) WHERE tweet_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS place_cells (
  cell text PRIMARY KEY,
  city text,
  country text,
  fetched_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at bigint NOT NULL,
  updated_by text
);

CREATE TABLE IF NOT EXISTS desk_logins (
  at bigint NOT NULL,
  address text NOT NULL,
  ok boolean NOT NULL
);

CREATE INDEX IF NOT EXISTS desk_logins_at ON desk_logins (at);
