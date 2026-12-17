/**
 * Sample data for the home page's live board, for local design work only: `/api/stats` serves it
 * when XMAS_DEMO_STATS=1 and the app is not a production build. Nothing here touches the database;
 * the drops, claims and wallets are made up. A new claim "lands" every 30 seconds so the board's
 * animations can be seen.
 */
import {liveStats, type Lookup} from "./stats";
import {MemoryDropsStore, type ClaimRow, type DropRow} from "./store";
import {SOL_INFO, type TokenInfo} from "./token-info";

export const demoStatsOn = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => env.XMAS_DEMO_STATS === "1" && env.NODE_ENV !== "production";

const SOL = "11111111111111111111111111111111";
const XMAS = "XMASdemo1111111111111111111111111111111111";
const STOCK = "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB";
const NFT_PROGRAM = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";
const TOKEN_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

const CITIES: readonly {name: string; country: string; lat: number; lng: number; drops: number}[] = [
  {name: "London", country: "GB", lat: 51.5072, lng: -0.1276, drops: 7},
  {name: "New York", country: "US", lat: 40.7128, lng: -74.006, drops: 5},
  {name: "Paris", country: "FR", lat: 48.8566, lng: 2.3522, drops: 4},
  {name: "Berlin", country: "DE", lat: 52.52, lng: 13.405, drops: 3},
  {name: "Dubai", country: "AE", lat: 25.2048, lng: 55.2708, drops: 2},
  {name: "Tokyo", country: "JP", lat: 35.6762, lng: 139.6503, drops: 2},
  {name: "Lagos", country: "NG", lat: 6.5244, lng: 3.3792, drops: 1},
];

const TITLES = ["Covent Garden tree", "Ice rink giveaway", "Market stall surprise", "Station clock", "Park gates", "Riverside lights", "Christmas market"];

function wallet(i: number): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let s = "";
  let x = (i + 7) * 2_654_435_761;
  for (let k = 0; k < 44; k++) {
    x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
    s += alphabet[x % alphabet.length];
  }
  return s;
}

function drop(id: number, over: Partial<DropRow>): DropRow {
  return {
    id: String(id),
    groupId: `g${id}`,
    place: 0,
    pubkey: `pk${id}`,
    creator: "demo",
    mint: SOL,
    tokenProgram: "11111111111111111111111111111111",
    tier: "team",
    type: "location_only",
    codeKind: null,
    title: "Demo drop",
    lat: 0,
    lng: 0,
    radiusM: 80,
    country: "GB",
    amountPerClaim: "50000000",
    claimLimit: 25,
    opensAt: 0,
    expiresAt: 4_000_000_000,
    rotatingSecret: null,
    bufferPerClaim: "0",
    status: "active",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

const PRIZES: readonly Partial<DropRow>[] = [
  {mint: SOL, amountPerClaim: "50000000"},
  {mint: XMAS, tokenProgram: TOKEN_PROGRAM, amountPerClaim: "25000000000"},
  {mint: SOL, amountPerClaim: "100000000"},
  {mint: STOCK, tokenProgram: TOKEN_PROGRAM, amountPerClaim: "10000000"},
  {mint: "collection1", tokenProgram: NFT_PROGRAM, amountPerClaim: "1"},
];

export async function demoStats(now: number) {
  const store = new MemoryDropsStore();
  const rows: DropRow[] = [];
  let id = 1000;
  CITIES.forEach((c, ci) => {
    for (let k = 0; k < c.drops; k++) {
      const prize = PRIZES[(ci + k) % PRIZES.length]!;
      rows.push(drop(id++, {...prize, title: TITLES[(ci + k) % TITLES.length]!, country: c.country, lat: c.lat + (k - 1) * 0.012, lng: c.lng + (k % 2) * 0.015, claimLimit: 20 + k * 5}));
    }
  });
  const pot = drop(id++, {type: "sleigh_pot", amountPerClaim: "5000000", title: "Sleigh pot"});
  await store.insertDrops([...rows, pot]);

  // Past claims, plus one new claim every 30 seconds.
  const tick = Math.floor(now / 30);
  const claims: ClaimRow[] = [];
  for (let i = 0; i < 40; i++) {
    const n = tick - i;
    const d = n % 6 === 0 ? pot : rows[(n * 7) % rows.length]!;
    claims.push({id: `demo-${n}`, dropId: d.id, groupId: d.groupId, wallet: wallet(n % 23), device: `dev-${n}`, xAccount: null, status: "paid", reason: null, createdAt: n * 30 - 20, updatedAt: n * 30, paidSig: null, network: null, coarseLat: null, coarseLng: null});
  }
  for (const c of claims) store.claims.set(c.id, c);

  const lookup: Lookup = async (lat, lng) => {
    const c = CITIES.reduce((best, x) => (Math.hypot(x.lat - lat, x.lng - lng) < Math.hypot(best.lat - lat, best.lng - lng) ? x : best));
    return {city: c.name, country: c.country};
  };
  const stats = await liveStats(store, now, lookup);
  const tokens: Record<string, TokenInfo & {imageUrl: string | null}> = {
    [SOL]: {...SOL_INFO, imageUrl: null},
    [XMAS]: {mint: XMAS, decimals: 6, name: "Christmas Coin", symbol: "XMAS", transferFeeBps: 0, uiMultiplier: 1, permanentDelegate: false, imageUrl: null},
    [STOCK]: {mint: STOCK, decimals: 8, name: "Apple xStock", symbol: "AAPLx", transferFeeBps: 0, uiMultiplier: 1, permanentDelegate: true, imageUrl: null},
  };
  return {...stats, tokens};
}
