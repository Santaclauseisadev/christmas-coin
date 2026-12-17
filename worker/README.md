# Christmas Coin drops worker

A small, long-running Node service that sits beside the web app and the shared Postgres. It does
three jobs:

| Job | Every | What |
|---|---|---|
| `payout` | 1 minute | Pays queued claims on Solana through the `xmas_drops` program. |
| `push` | 30 seconds | "Ping me when it lands": one Web Push message per paid claim to the claimer's subscribed browsers. Only when VAPID keys are set. |
| `privacy` | daily | Claim attempts older than 30 days lose their IP, IP hash, raw GPS and IP location; only inside/outside and a distance band are kept. Sleigh walk readings (`sleigh_trail`) older than 30 days are deleted. |

Jobs never overlap themselves, and both `payout` and `push` run under a database lock
(`drop_payout_lock`), so even two instances never pay or ping at the same time.

## How a payout run works

1. Takes queued claims that have waited the settlement delay (`XMAS_DROPS_SETTLE_MINUTES`,
   default 2), or that sit on a place expiring within 30 minutes, oldest first, 50 at a time, for
   up to 8 minutes a run.
2. Claims on a place paused (on the site or on chain) wait. Claims on a place that expired on chain
   or has paid its last claim are rejected (the program would refuse them forever). Claims whose
   place account is missing are held.
3. If the wallet's `ClaimRecord` already exists, the claim is recorded as paid with that payout's
   signature: a wallet is never paid twice.
4. The payout review holds suspicious clusters for the team to look at (it never rejects):
   - 10+ claims from one network (ASN) on a place within any hour (200 on an `event` place);
   - 30+ claims on a place within any 10 minutes (no burst rule on an `event` place);
   - 3+ claiming wallets across a drop whose first SOL came from the same wallet (exchanges and
     other services with 1,000+ transactions are ignored). Funders are looked up once and cached.
   Daily sleigh pots (tier `sleigh`) have no one-network rule and no burst rule: their claims come
   from everywhere and share the big mobile carriers. The funding-wallet rule still applies.
   A claim an admin released (reason starting with `released`) is never held by these rules again.
5. Holder-only drops (a `hold` condition in `drop_conditions`): the wallet's balance of that token
   is read again right before paying. A wallet that no longer holds the minimum is held for review;
   one whose balance can't be read waits for the next run. A claim the team released is paid anyway.
6. The rest are paid: `payout_sol` for SOL drops (mint = System Program), `payout` for SPL and
   Token-2022 drops (the claimer's token account is created idempotently by the program), and
   `payout_nft` for NFT drops (`token_program` = Metaplex Core; mints "<name> #<n>" into the drop's
   collection with the name and metadata URI from `drop_nft`; a claim whose `drop_nft` row is
   missing is held). The relayer signs and pays the fee, so claimers need no SOL.
   - Expired / limit reached: rejected with the program's error.
   - "Already in use" (the claim record exists): recorded as paid.
   - Paused: waits.
   - Anything else: retried next run; held after 5 failed runs.

**Alarms.** The run stops and logs `ALARM: ...` (level `error`, `alarm: true`) when the relayer is
not the program's payout authority, when the config account is missing, or when the relayer holds
less than 0.01 SOL. Point your host's log alerts at `"alarm":true`. While the program is paused,
nothing is paid (not an alarm).

## Environment

See `.env.example`.

| Name | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | The same Postgres the web app uses. Add `?sslmode=require` for hosted databases that need TLS. |
| `SOLANA_RPC_URL` | for payouts | A reliable RPC (a paid one on mainnet). |
| `XMAS_DROPS_PROGRAM_ID` | for payouts | The deployed program id (`program/PROGRAM_ID`). Never hardcoded. |
| `XMAS_DROPS_RELAYER_KEY` | for payouts | Secret. The config's payout authority: base58 secret key or a JSON byte array. Never logged. |
| `XMAS_DROPS_SETTLE_MINUTES` | no | Queue wait before payout, default `2`. |
| `XMAS_VAPID_PUBLIC_KEY`, `XMAS_VAPID_PRIVATE_KEY` | for pings | Generate once with `npx web-push generate-vapid-keys`. The web app must hand browsers the same public key. |
| `XMAS_VAPID_SUBJECT` | no | `mailto:` or `https:` contact for push services. |
| `LOG_LEVEL` | no | `debug`, `info` (default), `warn`, `error`. |

Without the three payout variables the worker still starts, logs that payouts are not configured,
and runs only the other jobs.

## Running

Node 22 or newer.

```sh
cd worker
npm install
cp .env.example .env   # fill it in; never commit it
set -a; . ./.env; set +a
npm start              # or: npm run dev (restarts on change)
```

On start the worker applies its own migrations (`src/migrations/`: the lock, retry counts and the
funder caches, recorded in `xmas_worker_migrations`). The web app creates its own tables on first
use; until then every job just logs a note.

Checks:

```sh
npm test         # vitest, against an in-process Postgres (PGlite); no database or RPC needed
npm run typecheck
```

The tests build the web app's tables from `src/schema.sql`. Keep that file identical to the web
app's schema so a renamed column fails here first. `src/idl/xmas_drops.json` is the program's
IDL; the tests check the hand-built `payout`, `payout_sol` and `payout_nft` instructions against it. Refresh it
after the program changes.

## Deploying (Vercel)

The worker runs on Vercel as the `christmas-coin-worker` project. There is no long-running process:
three Vercel Schedules call private functions (no public URL) that each do one run and return.

| Schedule | Cron | Function | Job |
|---|---|---|---|
| `drops-payout` | every minute | `api/payout` | Pay queued claims (stops taking new ones after 4 minutes) |
| `drops-push` | every minute | `api/push` | Ping wallets whose prize landed |
| `drops-privacy` | 03:17 UTC daily | `api/privacy` | Trim claim attempts older than 30 days |

- Config is in `vercel.json`. The functions are `api/*.ts`, and they call `src/scheduled.ts`.
- `DATABASE_URL` comes from the Neon database connected to both projects. Set the other variables
  above in the project's environment, with the keys marked sensitive.
- The payout lock in the database stops overlapping runs from paying the same claim.
- Deploy with `vercel deploy --prod` from `worker/`. Check with `vercel schedules list` and
  `vercel schedules executions list drops-payout`, and run one now with
  `vercel schedules invoke drops-payout`.
- Never rename a schedule: that resets its history.

`npm start` still runs the same jobs as a long-lived local process (useful for development).
