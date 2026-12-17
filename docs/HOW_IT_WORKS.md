# How Christmas Coin drops work

## A drop

A drop is a prize at a real place: a pin, a radius (for example 50 m), an amount per claim, a
claim limit and a time window. The prize is locked in the Solana program when the drop is created,
so every claim is backed by funds that are already on-chain.

Drops are for **Christmas Coin holders**: a wallet must hold at least **$20 worth** of Christmas Coin
at the moment it claims. A holder claims a drop
by **being there**: anyone holding enough Christmas Coin whose phone is inside the radius can claim
it once.
There is no code to scan. Every claim still goes through the location, network and device checks
below, and prizes per claim are kept modest because GPS can be faked by a determined cheater.

## Claiming

1. Go to the spot and open the drop from the map.
2. Connect a Solana wallet that holds at least $20 worth of Christmas Coin, and sign a short
   message. No transaction, and no SOL needed.
3. First time only: create a passkey on the phone (Face ID or fingerprint).
4. Allow precise location. The page takes a few readings.
5. The server checks the claim. If it passes, the prize is queued and paid within a few minutes.
   The network fee is covered by the drop.

## Anti-cheat

Every decision is made on the server, never on the phone. Checks include:

- The wallet holds at least $20 worth of Christmas Coin when claiming. The $20 becomes a token
  amount at that moment's price (from Jupiter's price API, cached for a minute), and that amount is
  saved with the claim. Just before payment the wallet must still hold that same amount, so a price
  dip in between doesn't cost anyone their prize, but selling does. If no price can be read, claims
  wait rather than pass. On devnet, `XMAS_TEST_PRICE_USD` stands in for the price.

- The wallet signature is fresh, and the wallet has not claimed this drop before (also enforced
  on-chain).
- The wallet is not brand new, and claim limits apply per wallet and per phone.
- No VPN, proxy, Tor or iCloud Private Relay, and the network's location fits the drop's country
  and area.
- GPS readings are inside the radius, accurate, recent, and look like real GPS.
- Travel between claims is physically possible.
- Rate limits stop guessing codes or locations.
- A review step holds suspicious clusters (many claims from one network, or wallets funded from
  one source) for the team to release or reject.

## Sleigh Drops

A sleigh drop is a prize placed for **one holder alone**, a short walk from where they are.

1. On the drops map, tap **Find a sleigh drop near me**. The button stays grey and says why when it
   can't be used: the wallet isn't a holder, X isn't verified, today's sleigh drop is already
   done, there's no pot today, or the day's sleigh drops have finished.
2. Sign a free message with your wallet. The page takes one location reading.
3. The server picks a safe public spot 200 to 1,000 m away from OpenStreetMap: a park, a square,
   a pedestrian street or plaza, the edge of a playground, or a public garden. Private ground,
   water, motorways and trunk roads, railway lines, military areas and buildings are never used.
   If there is no safe spot nearby, no drop is made.
4. A little sleigh pin appears on the map with its circle, a 30:00 countdown, the distance left and
   links for walking directions in Apple Maps or Google Maps.
5. Walk there with the page open. Walk, don't drive, and watch the road. While the page is open
   it sends a location reading every 25 seconds, so the server can see the walk.
6. Inside the circle, tap **Claim**. The claim goes through the same checks as any drop (wallet
   signature, optional passkey, network, GPS inside the circle and real, impossible travel, rate
   limits and the Christmas Coin balance). The server also checks that the walk was believable:
   it started near where you asked, has at least four readings over the trip, has no stretch
   faster than 15 km/h, and took at least as long as walking the straight line at that speed.
   Cars and bikes are refused.
7. **Post about it on X.** Before the claim unlocks, the card shows a post already written for you
   (it names $XMAS and, once the coin is live, its contract address). Tap **Post it on X**, send it
   from the X account you signed in with, come back and tap **Check my post**. The site finds the
   post on your account. If X won't list your posts, paste the post's link instead. The post must
   be by your signed-in X account, made today, name $XMAS or the contract address, and not have
   been used for another sleigh drop. The team can turn this step off on the sleigh settings page.
8. If the 30 minutes run out, the sleigh drop melts. Try again tomorrow.

Each wallet (and each verified X account) can win one sleigh prize a day, and may ask for at most
three sleigh drops a day. Asking needs a verified X account unless the team turns that off.
Sleigh prizes come from a daily pot the team funds (see [`TREASURY.md`](TREASURY.md)); each sleigh
drop that is out holds one of the pot's prizes, so the pot never promises more than it holds. New
sleigh drops stop 45 minutes before the day's pot ends.

## Privacy

Location readings and IP addresses are kept for 30 days for fraud review. After that, only
"inside or outside" and a distance band remain. Nothing is stored for people who only browse the
map.

For a sleigh drop, the spot, the starting position rounded to about 100 m, and the readings sent
during the walk are kept to judge the claim. Walk readings are deleted after 30 days. Only a grid
square of about 1 km around you is sent to OpenStreetMap's Overpass service to find safe spots,
never your own position.

## The admin desk

The team's desk is at `/admin` (it isn't linked from the site's menu). It opens with either an
admin wallet (one on `XMAS_ADMIN_WALLETS`) or the desk password.

- The desk shows live drops, claims today, claims held for review, prizes paid, the treasury and
  relayer balances, the sleigh drops switch and the $20 holding rule at today's price.
- With the password alone, the team can view everything, review held claims, export claimers and
  change sleigh settings. Anything that signs or moves funds (creating, ending or closing a drop,
  funding sleigh pots) still needs an admin wallet.
- The first password is set from the desk by someone signed in with an admin wallet. After that,
  an admin wallet, or someone who knows the current password, can change it. Changing it signs out
  everyone else.
- Only a scrypt hash of the password is stored. It must be at least 12 characters, and wrong
  guesses are limited to 8 per network address and 40 in total per 15 minutes.
