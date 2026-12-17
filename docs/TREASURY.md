# Treasury

## Where the money comes from

Christmas Coin launches on pump.fun. pump.fun pays a creator fee on every trade, both on the
bonding curve and after the token graduates to its pool. Those creator fees are the treasury's
income.

- The token's **creator wallet is the treasury**. It launches the token on pump.fun, receives the
  creator fees, and funds every drop. It is published so anyone can follow the money.
- The team claims accrued creator fees into the treasury regularly and publishes each claim.

## Where the money goes

All of it goes to drops. Each drop's prize is deposited into the drops program when it is
created. Anyone can verify on-chain how much each drop holds, how much has been claimed, and
where it went.

Prizes can be:

- **SOL**
- **Christmas Coin**, bought on the open market with treasury SOL
- **Other tokens**, such as USDC or tokenized stocks (for example xStocks). Tokenized stocks carry
  issuer controls and regional restrictions. Only mints the team has reviewed are allowed, and the
  drop's page says what the prize is.

## The daily sleigh pot

Sleigh drops (see [`HOW_IT_WORKS.md`](HOW_IT_WORKS.md#sleigh-drops)) are paid from a **daily sleigh
pot**. A pot is an ordinary SOL drop in the drops program, made by the treasury wallet:

- it opens at 00:00 UTC on its day and expires 24 hours later;
- its amount per claim is the sleigh prize (0.005 SOL by default, set on the team's sleigh page);
- its claim limit is the day's budget divided by the prize. For example 0.5 SOL a day at
  0.005 SOL buys 100 sleigh prizes;
- the program pays a wallet once per drop, so one pot per day means one sleigh prize per wallet
  per day;
- it is only for Christmas Coin holders, like every drop.

The team funds pots from `/admin/sleigh` ("Fund pots": first day, number of days, SOL per day).
The treasury wallet signs one `create_sol_drop` per day, co-signed by the quote key, and the SOL
for every prize (plus a small per-claim buffer that pays the claim's network costs) is locked in
the program right away. Anyone can check each pot's balance and claims on chain.

Unclaimed SOL is not lost: after a pot's day ends, the team closes it from its page and the rest
comes back to the treasury. The budget per day is the team's choice and can change from day to
day; nothing is fixed in the code.

## Keys

| Key | Holds | Kept |
|---|---|---|
| Treasury (the creator wallet) | Fee income and unspent prize funds; funds and closes drops | Held by the team, offline backup of its key |
| Program admin | Can pause the program and rotate keys | The creator wallet |
| Quote key | Co-signs drop creation, so only the team's server can create drops | Server secret |
| Relayer key | Pays claims, and only one fixed amount per wallet per drop | Worker secret, small SOL balance |

A leaked relayer key cannot empty a drop: the program only lets it pay the set amount to a
wallet that has not claimed that drop, inside the drop's window and limit.
