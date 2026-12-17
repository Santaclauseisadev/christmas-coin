import type {NextRequest} from "next/server";
import {MAX_ACCURACY_M, READINGS, WALLET_MIN_AGE_SECS} from "@/drops/checks";
import {MAX_IP_DISTANCE_M} from "@/drops/network";
import {X_MIN_AGE_SECS, X_MIN_FOLLOWERS} from "@/drops/x";
import {readDropsConfig} from "@/drops/chain";
import {adminWallets, isAdmin} from "@/drops/config";
import {DESK_COOKIE, openDesk, storedPassword} from "@/drops/desk";
import {dropsContext, json, nowSecs, sessionWallet} from "@/drops/http";
import {holdFloorFor, minHoldUsd, usdPrice} from "@/drops/price";
import {loadSettings, todaysPot} from "@/drops/sleigh-flow";

const SOL_MINTS = new Set(["11111111111111111111111111111111", "So11111111111111111111111111111111111111112"]);

/**
 * GET: the admin desk. Without access it says only whether a password is set (for the sign-in
 * screen). With an admin wallet or the desk password: the overview numbers, wallet balances, the
 * $20 rule at today's price, the admin wallet list and the sleigh switch.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const now = nowSecs();
  const stored = await storedPassword(ctx.store);
  const wallet = sessionWallet(request, ctx.root);
  const viaWallet = wallet !== null && isAdmin(wallet);
  const viaDesk = openDesk(ctx.root, request.cookies.get(DESK_COOKIE)?.value, stored, now);
  if (!viaWallet && !viaDesk) return json({access: null, passwordSet: stored !== null, signedInWallet: wallet});

  const conn = ctx.conn;
  const [live, today, ever, totals, sleigh, pot, config] = await Promise.all([
    ctx.store.liveDrops(now),
    ctx.store.claimCounts(now - 86_400),
    ctx.store.claimCounts(0),
    ctx.store.paidTotals(),
    loadSettings(ctx.store),
    todaysPot(ctx.store, now),
    conn === null ? null : readDropsConfig(conn, ctx.program).catch(() => null),
  ]);
  const balance = async (address: string | undefined) => (conn === null || address === undefined ? null : await conn.getBalance(new (await import("@solana/web3.js")).PublicKey(address)).catch(() => null));
  const treasury = config?.treasury.toBase58();
  const relayer = config?.payoutAuthority.toBase58();
  const coin = (process.env.NEXT_PUBLIC_TOKEN_MINT ?? "").trim() || null;
  const [treasuryLamports, relayerLamports, price, floor] = await Promise.all([
    balance(treasury),
    balance(relayer),
    coin === null ? null : usdPrice(coin),
    coin === null ? null : holdFloorFor(conn)(coin, "1"),
  ]);
  const places = new Set(live.map((d) => `${d.groupId}:${d.place}`));
  return json({
    access: viaWallet ? {via: "wallet", wallet} : {via: "password"},
    passwordSet: stored !== null,
    overview: {
      liveDrops: places.size,
      claimsToday: today,
      heldNow: ever.held,
      queuedNow: ever.queued,
      paidClaims: totals.claims,
      holdersRewarded: totals.claimers,
      solPaidLamports: totals.prizes.filter((p) => SOL_MINTS.has(p.mint)).reduce((n, p) => n + BigInt(p.amount), 0n).toString(),
    },
    wallets: {
      treasury: treasury === undefined ? null : {address: treasury, lamports: treasuryLamports},
      relayer: relayer === undefined ? null : {address: relayer, lamports: relayerLamports},
      programPaused: config?.paused ?? null,
    },
    rule: {usd: minHoldUsd(), coinMint: coin, price, minimum: floor?.minimum ?? null},
    admins: [...adminWallets()],
    sleigh: {
      enabled: sleigh.enabled,
      prizeLamports: sleigh.prizeLamports,
      prizeUsd: sleigh.prizeUsd,
      todayLeft: pot?.left ?? null,
      todayClaimed: pot?.claimed ?? null,
      todayReserved: pot?.reserved ?? null,
      // Most people today's pot can pay: one prize each.
      todayMax: pot?.pot.claimLimit ?? null,
      todayPrizeLamports: pot?.pot.amountPerClaim ?? null,
    },
    // The checks every claim passes (shown on the desk; enforced in claim.ts and sleigh-flow.ts).
    checks: {
      holdUsd: minHoldUsd(),
      walletAgeMin: WALLET_MIN_AGE_SECS / 60,
      xMinAgeDays: X_MIN_AGE_SECS / 86_400,
      xMinFollowers: X_MIN_FOLLOWERS,
      xSignInReady: Boolean(process.env.X_CLIENT_ID?.trim() && process.env.X_CLIENT_SECRET?.trim()),
      sleighRequireX: sleigh.requireX,
      sleighRequireTweet: sleigh.requireTweet,
      sleighMaxSpeedKmh: sleigh.maxSpeedKmh,
      gpsReadings: READINGS,
      gpsMaxAccuracyM: MAX_ACCURACY_M,
      ipMaxDistanceKm: MAX_IP_DISTANCE_M / 1000,
      proxycheck: Boolean(process.env.PROXYCHECK_API_KEY?.trim()),
      ipapi: Boolean(process.env.IPAPI_IS_API_KEY?.trim()),
    },
  });
}
