# xmas_drops

The on-chain part of Christmas Coin drops. The team funds each drop from its treasury (SPL Token,
Token-2022 or plain SOL), and the relayer key pays one fixed amount per wallet, once per drop,
within the drop's claim limit and time window. Every drop creation must be co-signed by the quote
authority, a key held only by the team's server, so only the team can create drops.

Program id: see `PROGRAM_ID` (also in `Anchor.toml` and `declare_id!`). Apps read it from
`XMAS_DROPS_PROGRAM_ID`.

Instructions: `init_config`, `set_config`, `create_drop`, `payout`, `pause_drop`, `end_early`,
`close_drop`, `create_sol_drop`, `payout_sol`, `close_sol_drop`, `create_nft_drop`, `payout_nft`.
NFT drops mint one Metaplex Core asset (`CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d`) per claim
into a collection that names the drop as an update delegate; they close with `close_sol_drop`.
PDA seeds: `drops_config`,
`["drop", creator, drop_id u64 LE]`, `["claim", drop, wallet]`.

## Toolchain

Anchor CLI 1.2.0, Solana CLI 4.x, Rust 1.98.1 (pinned in `rust-toolchain.toml`).

## Build

```sh
cd program
anchor build
cp target/idl/xmas_drops.json idl/xmas_drops.json
cp target/idl/xmas_drops.json ../web/src/drops/idl/xmas_drops.json
cp target/idl/xmas_drops.json ../worker/src/idl/xmas_drops.json
```

Anchor builds SBPF v3 by default, the only bytecode new deployments accept on devnet.

## Test

```sh
cd program
anchor build   # SBPF v3 (devnet accepts only v3 for new deploys); the tests load target/deploy/xmas_drops.so
cargo test
```

The LiteSVM tests cover creation with and without the quote co-signature, Token and Token-2022
(with transfer fee) funding, payouts, limits, windows, pausing, ending early, closing, config
rotation, SOL drops and NFT drops. The NFT tests load the public Metaplex Core program from
`tests/fixtures/mpl_core.so`.

## Upgrading the devnet deployment

The NFT instructions were added after the first devnet deploy. They add instructions and one
error code at the end (`BadNftData`, 6019); `DropsConfig`, `Drop` and `ClaimRecord` are unchanged,
so existing accounts keep working. The new binary is larger than the first one, so the program
data account may need extending before the upgrade (`solana program extend <PROGRAM_ID> <bytes>`)
if your CLI does not extend automatically.

## Deploy to devnet

The program keypair lives at `target/deploy/xmas_drops-keypair.json`. It is gitignored: back it up
somewhere safe, since it is the only way to deploy to this program id.

```sh
solana config set --url devnet
solana balance                       # deploying needs roughly 3 SOL on devnet
anchor build
anchor deploy --provider.cluster devnet
```

Then call `init_config` once from the admin wallet (the signer becomes `admin`):

| Param              | Value                                                                    |
| ------------------ | ------------------------------------------------------------------------ |
| `admin`            | The signer. On mainnet, the creator wallet (it is also the treasury). |
| `payout_authority` | The relayer's public key (`XMAS_DROPS_RELAYER_KEY`, used by the worker). |
| `quote_authority`  | The server's co-signing public key (`XMAS_DROPS_QUOTE_KEY`).             |
| `treasury`         | The team treasury wallet. The server always passes `fee_lamports = 0`.   |

`set_config` (admin only) rotates any of these keys and pauses or resumes the whole program.

## One-time setup script

`scripts/init-config.mjs` runs `init_config`. Run it from a folder where `@solana/web3.js`
resolves (for example `worker/`):

```sh
node ../program/scripts/init-config.mjs <rpc> <admin-keypair.json> <relayer-pubkey> <quote-pubkey> <treasury-pubkey>
```

Devnet (December 2026): program `AwEPQwiG89tpApSde146FfjGFXxJuPDrKWrcC2H8QnMD`, config
`4quu3MszcWDHmBsysFWGXjZnAS3yZzPHxgbieozsnKUi`.
