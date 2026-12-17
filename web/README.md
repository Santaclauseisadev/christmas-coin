# Christmas Coin web

The Christmas Coin site: a festive landing page, the public drops map, the claim page, and the
team's admin dashboard for creating and running prize drops on Solana. Built with Next.js (App
Router), React 19, Tailwind v4 and vitest.

Drops are team-only. An admin wallet funds each drop into an on-chain vault (the `xmas_drops`
program); claimers prove they are at the spot (GPS, network checks and, usually, a code shown or
printed there) and the payout worker in `../worker` pays them.

## Run

```sh
npm install
cp .env.example .env.local   # fill in what you need; see below
npm run dev                  # http://localhost:3000
npm run typecheck
npm test
npm run build
```

Nothing is required to build. Missing configuration only switches features off at request time:
the drops API answers 503 with a plain message until `XMAS_DROPS_PROGRAM_ID`, `XMAS_DROPS_SECRET`
and a database are set. Outside production, a missing `DATABASE_URL` falls back to an in-memory
store (lost on restart), which is handy for local work.

## Configuration

See `.env.example` for every variable. The ones that matter most:

| Variable | Used for |
| --- | --- |
| `SOLANA_RPC_URL` | Reading the chain, relaying signed transactions, wallet age checks |
| `XMAS_DROPS_PROGRAM_ID` | The deployed `xmas_drops` program |
| `DATABASE_URL` | Postgres; tables are created on first use (`src/drops/schema.ts`, identical to `../worker/src/schema.sql`) |
| `XMAS_DROPS_QUOTE_KEY` | Co-signs every `create_drop`; must match the program config's quote authority. Secret |
| `XMAS_DROPS_SECRET` | Root secret for admin sessions, sealed rotating-code secrets and IP hashes. Secret |
| `XMAS_ADMIN_WALLETS` | Comma-separated wallets that may sign in at `/admin` and create drops (re-read on every request) |
| `XMAS_ALLOWED_DELEGATE_MINTS` | Mints allowed despite a permanent delegate (tokenized stocks) |
| `PROXYCHECK_API_KEY`, `IPAPI_IS_API_KEY` | VPN / proxy / hosting detection and IP location for claims |
| `NEXT_PUBLIC_SITE_URL` | The public origin: sign-in messages, passkeys and QR links use it |
| `NEXT_PUBLIC_SOLANA_CLUSTER` | `devnet` or `mainnet-beta` |
| `NEXT_PUBLIC_TOKEN_MINT`, `NEXT_PUBLIC_TOKEN_SYMBOL` | Christmas Coin's mint and ticker: the home page, the wizard's prefilled CA, and (when set) the only mint a drop's hold condition may name |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob, for drop pictures (map pin, claim page, NFT image). Unset: no picture uploads. Secret |
| `X_CLIENT_ID`, `X_CLIENT_SECRET` | "Verify with X" via X's OAuth 2.0 (PKCE). Callback URL `<NEXT_PUBLIC_SITE_URL>/api/x/callback`, scopes `tweet.read users.read`. Unset: the button is grey with the reason. Secret |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | Web Push for "ping me when it lands"; must match the worker's `XMAS_VAPID_PUBLIC_KEY` |
| `XMAS_OVERPASS_URL` | The OpenStreetMap Overpass API endpoint sleigh drops use to find safe spots. Default `https://overpass-api.de/api/interpreter` |

The app trusts `X-Forwarded-For` only from the right (Cloudflare's ranges, then the host's proxy);
see `src/drops/ip.ts` if you deploy behind something else.

## Pages

- `/` what Christmas Coin is and how to claim
- `/drops` globe and list of live drops (MapLibre on OpenFreeMap tiles; no key)
- `/d/[id]` claim page: the drop's picture, the Christmas Coin minimum and the wallet's balance,
  the prize choice when a place has several, wallet (Wallet Standard, or Phantom / Solflare
  deeplinks on phones), optional "Verify with X", optional passkey, three location readings, then
  "On its way" with status polling and an optional push ping
- `/admin` team dashboard; `/admin/new` create wizard (Christmas Coin CA checked on chain and the
  minimum to hold, picture, one or more places, up to three prizes of SOL, tokens or an NFT, X and
  allowlist options); `/admin/drops/[id]` manage (places, prizes, pause, end early, close,
  held-claim review, CSV export); `/admin/drops/[id]/screen` rotating code screen;
  `/admin/drops/[id]/codes` printable single-use code sheet
- `/admin/sleigh` sleigh drops: the switch (and pause button), settings, today's pot (funded,
  claimed, reserved by live sleigh drops, left), upcoming pots, "Fund pots", and the live sleigh
  drops on a map (rounded to about 100 m)
- `/privacy`, `/terms`

## How a claim is checked

All on the server (`src/drops/claim.ts`), in order: drop open and not full; per-IP rate limit; the
code (rotating 30-second window, or a single-use code spent atomically); a fresh Sign In With
Solana message for this drop; the phone's passkey if it has one; per-wallet and per-phone rate
limits; one claim per wallet; wallet age (30 minutes); one claim per person per drop and 3 a day;
network (VPN, proxy, Tor, hosting refused; country and distance must agree with the drop; iCloud
Private Relay exits pass only when Apple lists them in the drop's country); GPS inside the circle;
GPS looks real and agrees with the network; impossible travel. Then the claim is queued for the
worker, which applies its own crowd review before paying.

Drops have a review tier: `team` (default, strict) or `event` (the wizard's "Crowd event (venue
Wi-Fi)" option, for venues where many claimers share one network).

## Holders only

Every drop is for Christmas Coin holders. The wizard asks for the Christmas Coin contract address
(prefilled from `NEXT_PUBLIC_TOKEN_MINT`), checks on chain that it is an SPL Token or Token-2022
mint and shows its name, symbol, picture and decimals, and takes the minimum a wallet must hold.
It is stored as the drop's `hold` condition (`drop_conditions`); the create API refuses a drop
without one, and when `NEXT_PUBLIC_TOKEN_MINT` is set the condition must name that mint. A claim
checks the wallet's balance at that moment (and, in "snapshot" mode, that it was in the holder
snapshot taken when the drop went live, `drop_eligible`); the worker checks again before paying.

## Places, prizes, pictures and NFTs

- A drop can have up to 100 places (rows sharing a `group_id`, `place` 0..n). Each person claims
  one place, unless the drop allows verified X accounts to collect every place (`allow_x_multi`).
- A place can offer up to three prizes (SOL, a token or an NFT); each prize is its own on-chain
  drop with its own claims, and the claimer picks one.
- Pictures are uploaded at `/api/drops/image` (admins only), re-encoded with sharp to a 512 px
  square WebP with metadata stripped, and stored on Vercel Blob as `drops/<sha256>.webp`.
- An NFT prize mints a Metaplex Core asset per claim into a collection made at creation. The
  picture and metadata are stored on Arweave through Irys, paid by the quote key (devnet Irys on
  devnet), and recorded in `drop_nft`.

## Verify with X

X's own OAuth 2.0 with PKCE (`src/lib/x-oauth.ts`): `/api/x/start` makes the authorize link,
`/api/x/callback` checks the state, swaps the code and seals the user's token in an HttpOnly
cookie; `/api/x/me` says whether X is set up and who is signed in. A verified account is 30+ days
old with 10+ followers; it lifts the daily cap from 3 to 10 claims (counted per X account), ties
the X account to one wallet per drop, and may collect every place when the drop allows it. In the
X developer portal, create an OAuth 2.0 "Web App" client with the callback URL
`<NEXT_PUBLIC_SITE_URL>/api/x/callback` and the scopes `tweet.read users.read`.

## Sleigh Drops

A holder taps "Find a sleigh drop near me" on `/drops`; the server places a drop for that wallet
alone at a safe public spot from OpenStreetMap (`src/drops/overpass.ts`), they walk there within
the time limit and claim it. Prizes come from the day's **sleigh pot**: an ordinary SOL drop
(`create_sol_drop`) stored as a `drops` row with `type = 'sleigh_pot'`, `tier = 'sleigh'`, at 0, 0,
titled "Sleigh pot YYYY-MM-DD", with the Christmas Coin hold condition. Pots never appear in public
lists, the map, nearby queries or the drop page, and `/api/drops/[id]/claim` refuses them. No
program change: one pot per UTC day gives one prize per wallet per day.

Code: `src/drops/sleigh.ts` (settings, days, walk checks), `src/drops/sleigh-flow.ts` (spawn,
track, claim, status), `src/drops/sleigh-pots.ts` (funding), `src/components/drops/sleigh-finder.tsx`
and `src/components/admin/sleigh-admin.tsx`.

Routes:

| Route | What |
| --- | --- |
| `GET /api/sleigh?wallet=` | The button's state: on/off, today's pot, the rules, and why it's grey for this wallet |
| `GET/POST/DELETE /api/sleigh/session` | The sleigh session: a signed "Sign in to find Christmas Coin sleigh drops." message (nonce purpose `sleigh`) becomes an HttpOnly cookie for 12 hours |
| `POST /api/sleigh/spawn` | `{reading}`: a sleigh drop for the session's wallet. Checks the switch, today's pot and its unreserved claims, the holder balance, verified X (when required), one active spawn and one prize a day, 3 tries a day, IP/wallet rate limits, VPN/network, wallet age; then picks the spot and reserves one claim of the pot under a lock |
| `GET /api/sleigh/[id]` | The session's sleigh drop |
| `POST /api/sleigh/[id]/track` | `{reading}`: one reading of the walk (the page sends one every 25 s while open) |
| `POST /api/sleigh/[id]/claim` | `{message, signature, passkey?, readings}`: the drop claim checks against the spawn's point and radius, plus the walk checks, then a `drop_claims` row on the pot (paid by the worker with `payout_sol`) and the spawn marked claimed. The message comes from `/api/drops/auth/nonce` with `purpose: "claim", spawnId` |
| `GET/POST /api/sleigh/admin` | Admins: the overview, and saving the settings |
| `POST /api/sleigh/admin/pots` | Admins: `{startDate, days, solPerDay, holdMinimum}` builds one `create_sol_drop` per day, co-signed by the quote key, for the admin's wallet to sign; then `/api/drops/confirm {groupId}` per pot (a pot that didn't land is rebuilt with `/api/drops/create {groupId}`) |

Settings (stored in `sleigh_settings`, edited on `/admin/sleigh`): switch (off until the team turns
it on), prize per claim (0.005 SOL; used for pots funded afterwards), distance range (200-1,000 m),
time limit (30 minutes), claim radius (40 m), require a verified X account (on), max walking speed
(15 km/h).

Tables: `sleigh_settings`; `sleigh_spawns` (wallet, X account, pot, spot, radius, country, origin
rounded to ~100 m, created/expires, status `active`/`claimed`/`expired`/`cancelled`, claim id;
one active spawn per wallet and per X account is a unique index); `sleigh_trail` (the walk's
readings, deleted by the worker after 30 days). An active spawn reserves one claim of its pot;
expired spawns free it. New spawns stop 45 minutes before the pot ends; a spawn never outlasts
the pot's last 10 minutes, and the worker's last-30-minutes rush pays late claims at once.

## Tokens

SOL drops store the system program address as the mint. Token drops refuse mints with a transfer
hook, and refuse a permanent delegate unless the mint is listed in `XMAS_ALLOWED_DELEGATE_MINTS`.
Tokens with the Scaled UI Amount extension are shown, and entered in the wizard, as wallets show
them (raw amount times the current multiplier).

## Tests

`npm test` runs the unit and route tests against the in-memory store. To also run the store
contract against Postgres, point `DROPS_TEST_DATABASE_URL` at a throwaway database.
