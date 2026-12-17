# Christmas Coin

Christmas Coin is a Solana token with one job: **turn its trading fees into prizes hidden at
real places.**

Website: [christmascoin.app](https://christmascoin.app) · X: [@Christmas_xyz](https://x.com/Christmas_xyz)

1. The token trades on pump.fun. Every trade pays a small creator fee.
2. Those fees collect in the Christmas Coin treasury.
3. The team uses the treasury to plant **drops**: pins on a map holding SOL, Christmas Coin, or
   other tokens, including tokenized stocks.
4. Christmas Coin holders can walk to a drop, prove they are there with their phone, and claim
   the prize straight to their wallet. Claimers must hold at least $20 worth of Christmas Coin.

Christmas Coin is a community giveaway token. It is not an investment, and it does not promise
any return.

## Repository

| Folder | What it is |
|---|---|
| [`program/`](program/) | The Solana program that holds each drop's prize and pays one claim per wallet |
| [`web/`](web/) | The website: map, claim page and the team's drop dashboard (Next.js) |
| [`worker/`](worker/) | The payout worker that checks queued claims and pays them on-chain |
| [`docs/`](docs/) | How it works, the treasury, and launch steps |

## Docs

- [`docs/HOW_IT_WORKS.md`](docs/HOW_IT_WORKS.md): drops, claiming and anti-cheat
- [`docs/TREASURY.md`](docs/TREASURY.md): where fees go and how drops are funded
- [`docs/LAUNCH.md`](docs/LAUNCH.md): the launch checklist

## Setup

Each folder has its own README and `.env.example`. Never commit real keys or `.env` files.
