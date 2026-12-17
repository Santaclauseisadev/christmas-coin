# Launch checklist

## Devnet
- [ ] Build and test the program (`program/README.md`).
- [ ] Deploy to devnet. Run `init_config` with the admin, relayer, quote key and treasury.
- [ ] Deploy the website and worker against devnet, with a Postgres database.
- [ ] Create a test SOL drop and a test token drop. Claim each from a real phone on site.
- [ ] Try to cheat: VPN, fake GPS, a second wallet on the same phone, an old code.

## Mainnet
- [ ] Back up the creator wallet (it is the treasury and the program admin).
- [ ] Deploy the program to mainnet. Run `init_config` with the creator wallet as admin and treasury.
- [ ] Fund the relayer with a small SOL balance. Set up alerts for low balance.
- [ ] Set the website and worker to mainnet.
- [ ] Launch the token on pump.fun from the creator wallet (the treasury).
- [ ] Check the $20 holding rule has a price: open `/api/drops/hold-floor?mint=<mint>` and see a
      `minimum`. Claims wait while no price can be read. Remove `XMAS_TEST_PRICE_USD` (it is
      ignored on mainnet anyway).
- [ ] Publish the mint address, the treasury address and the program address.
- [ ] Plant the first drops.

## Before real money
- [ ] Get legal advice on giveaways, and on prizes that are tokenized stocks, in the countries where
      drops run.
- [ ] Review the terms and privacy pages.

## Hosting

Everything runs on Vercel:

- **`christmas-coin`**: the website (`web/`).
- **`christmas-coin-worker`**: the payout jobs (`worker/`), run by Vercel Schedules.
- **Neon Postgres** (`christmas-coin-db`): connected to both projects.

Secrets are kept in each project's environment variables and marked sensitive. The relayer key is
only in the worker project, and the quote key is only in the website project.
