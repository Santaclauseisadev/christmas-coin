/**
 * Which tokens a drop may hold, and the sums that depend on the mint: the gross deposit under a
 * Token-2022 transfer fee, the per-claim SOL buffer, and the display multiplier of the Scaled UI
 * Amount extension.
 *
 * Refused, because the server will not co-sign a drop it cannot pay out safely:
 *   - a transfer hook: its extra accounts are never passed, so every payout would fail;
 *   - a permanent delegate: it could empty the vault at any time. The one exception is a mint the
 *     team lists in `XMAS_ALLOWED_DELEGATE_MINTS`: tokenized stocks (xStocks and the like) carry a
 *     permanent delegate held by their regulated issuer, and the team accepts that risk for them;
 *   - non-transferable tokens, and tokens whose new accounts start frozen.
 */
import {PublicKey} from "@solana/web3.js";

export const SPL_TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/**
 * A drop that pays native SOL stores the system program's address as its mint and token program,
 * as the program does. It is never a real mint, so the two kinds never mix.
 */
export const NATIVE_SOL = new PublicKey("11111111111111111111111111111111");
export const isNativeSol = (mint: string | PublicKey) => (typeof mint === "string" ? mint : mint.toBase58()) === NATIVE_SOL.toBase58();
/** The program's floor for a SOL drop: a brand-new wallet can't hold less than the rent minimum. */
export const MIN_SOL_PER_CLAIM = 1_000_000n;

const MINT_BASE = 82;
const ACCOUNT_BASE = 165;
export const EXT = {
  transferFeeConfig: 1,
  defaultAccountState: 6,
  nonTransferable: 9,
  interestBearing: 10,
  permanentDelegate: 12,
  transferHook: 14,
  scaledUiAmount: 25,
  pausable: 26,
} as const;

/** Token-2022 TLV extensions of a mint: base (82 bytes padded to 165), account-type byte, entries. */
export function mintExtensions(data: Buffer): Map<number, Buffer> {
  const out = new Map<number, Buffer>();
  if (data.length <= ACCOUNT_BASE) return out;
  let o = ACCOUNT_BASE + 1;
  while (o + 4 <= data.length) {
    const type = data.readUInt16LE(o);
    const len = data.readUInt16LE(o + 2);
    if (type === 0) break;
    out.set(type, data.subarray(o + 4, o + 4 + len));
    o += 4 + len;
  }
  return out;
}

export interface TransferFee {
  /** The higher of the older and newer rates, so the gross deposit covers whichever applies. */
  readonly bps: number;
  readonly maxFee: bigint;
}

/** The Scaled UI Amount extension: what wallets show is raw × multiplier. */
export interface ScaledUi {
  readonly multiplier: number;
  readonly newMultiplier: number;
  /** Unix seconds from which `newMultiplier` applies. */
  readonly newMultiplierFrom: number;
}

export interface ScreenedMint {
  readonly tokenProgram: PublicKey;
  readonly decimals: number;
  readonly fee: TransferFee | null;
  readonly extensions: readonly number[];
  /** True when a permanent delegate is set (allowed only for listed mints). */
  readonly permanentDelegate: boolean;
  readonly scaledUi: ScaledUi | null;
}

export type MintScreen = {ok: true; mint: ScreenedMint} | {ok: false; reason: string};

const zero = (b: Buffer) => b.every((x) => x === 0);

/** Reads the Scaled UI Amount config: authority (32), multiplier f64, timestamp i64, new multiplier f64. */
export function readScaledUi(ext: Buffer | undefined): ScaledUi | null {
  if (ext === undefined || ext.length < 56) return null;
  const multiplier = ext.readDoubleLE(32);
  const newMultiplierFrom = Number(ext.readBigInt64LE(40));
  const newMultiplier = ext.readDoubleLE(48);
  if (!Number.isFinite(multiplier) || multiplier <= 0) return null;
  return {multiplier, newMultiplierFrom, newMultiplier: Number.isFinite(newMultiplier) && newMultiplier > 0 ? newMultiplier : multiplier};
}

/** The multiplier in force at `nowSecs` (1 for a mint without the extension). */
export function uiMultiplier(s: ScaledUi | null, nowSecs: number): number {
  if (s === null) return 1;
  return nowSecs >= s.newMultiplierFrom ? s.newMultiplier : s.multiplier;
}

/**
 * Screens a mint account (its owner program and raw data). `allowDelegate` says whether this mint
 * is on the team's permanent-delegate list.
 */
export function screenMint(owner: PublicKey, data: Buffer, allowDelegate = false): MintScreen {
  const t22 = owner.equals(TOKEN_2022);
  if (!t22 && !owner.equals(SPL_TOKEN)) return {ok: false, reason: "That address is not a token mint."};
  if (data.length < MINT_BASE || data[45] !== 1) return {ok: false, reason: "That address is not a token mint."};
  const decimals = data[44]!;
  if (!t22) return {ok: true, mint: {tokenProgram: SPL_TOKEN, decimals, fee: null, extensions: [], permanentDelegate: false, scaledUi: null}};
  const ext = mintExtensions(data);
  // Refused even with no hook program set today: its authority could set one later.
  if (ext.get(EXT.transferHook) !== undefined) return {ok: false, reason: "Tokens with a transfer hook can't be used in a drop: payouts would fail."};
  const delegate = ext.get(EXT.permanentDelegate);
  const hasDelegate = delegate !== undefined && !zero(delegate.subarray(0, 32));
  if (hasDelegate && !allowDelegate) {
    return {ok: false, reason: "Tokens with a permanent delegate can't be used in a drop unless the team has listed the mint (XMAS_ALLOWED_DELEGATE_MINTS)."};
  }
  if (ext.has(EXT.nonTransferable)) return {ok: false, reason: "This token can't be transferred, so it can't be dropped."};
  const state = ext.get(EXT.defaultAccountState);
  if (state !== undefined && state[0] === 2) return {ok: false, reason: "New accounts for this token start frozen, so claimers could not receive it."};
  let fee: TransferFee | null = null;
  const f = ext.get(EXT.transferFeeConfig);
  if (f !== undefined && f.length >= 108) {
    // Two authorities (64), withheld (8), then older and newer {epoch u64, maximum u64, bps u16}.
    const olderMax = f.readBigUInt64LE(80);
    const olderBps = f.readUInt16LE(88);
    const newerMax = f.readBigUInt64LE(98);
    const newerBps = f.readUInt16LE(106);
    if (olderBps > 0 || newerBps > 0) fee = {bps: Math.max(olderBps, newerBps), maxFee: olderMax > newerMax ? olderMax : newerMax};
  }
  return {ok: true, mint: {tokenProgram: TOKEN_2022, decimals, fee, extensions: [...ext.keys()], permanentDelegate: hasDelegate, scaledUi: readScaledUi(ext.get(EXT.scaledUiAmount))}};
}

/** Token-2022's fee on a transfer of `amount`: ceil(amount × bps / 10,000), capped. */
export function transferFeeOn(amount: bigint, fee: TransferFee): bigint {
  if (fee.bps === 0 || amount === 0n) return 0n;
  const f = (amount * BigInt(fee.bps) + 9_999n) / 10_000n;
  return f > fee.maxFee ? fee.maxFee : f;
}

/** The smallest deposit that leaves at least `needed` in the vault after the transfer fee. */
export function grossDeposit(needed: bigint, fee: TransferFee | null): bigint {
  if (fee === null || fee.bps === 0) return needed;
  if (fee.bps >= 10_000) return needed + fee.maxFee;
  let d = (needed * 10_000n + BigInt(10_000 - fee.bps) - 1n) / BigInt(10_000 - fee.bps);
  const capped = needed + fee.maxFee;
  if (capped < d) d = capped;
  while (d - transferFeeOn(d, fee) < needed) d += 1n;
  // Step back while a smaller deposit still suffices (rounding can overshoot by a unit or two).
  while (d > needed && d - 1n - transferFeeOn(d - 1n, fee) >= needed) d -= 1n;
  return d;
}

/** Rent-exempt minimum for `bytes` of account data at today's rate (3,480 lamports/byte-year × 2). */
export const rentExempt = (bytes: number) => BigInt((bytes + 128) * 6_960);

/** The size of a claimer's associated token account for this mint. */
export function claimerAtaSize(mint: ScreenedMint): number {
  if (mint.tokenProgram.equals(SPL_TOKEN)) return ACCOUNT_BASE;
  // Account type byte, ImmutableOwner (4 + 0), plus what the mint's extensions require.
  let size = ACCOUNT_BASE + 1 + 4;
  if (mint.extensions.includes(EXT.transferFeeConfig)) size += 4 + 8; // TransferFeeAmount
  if (mint.extensions.includes(EXT.pausable)) size += 4; // PausableAccount
  return size;
}

/** `ClaimRecord`: discriminator, drop, wallet, paid_at, bump. */
export const CLAIM_RECORD_SIZE = 8 + 32 + 32 + 8 + 1;
/** The default set aside per claim: about 0.004 SOL. */
export const BUFFER_PER_CLAIM_DEFAULT = 4_000_000n;

/**
 * Lamports a drop sets aside per claim so claimers need no SOL: the claimer's token account and the
 * claim record's rent, plus the payout's 5,000-lamport signature fee, or 0.004 SOL if that is larger.
 */
export function bufferPerClaim(mint: ScreenedMint): bigint {
  // SOL drops: only the claim record's rent and the payout's fee (no token account), rounded up.
  if (mint.tokenProgram.equals(NATIVE_SOL)) return ((rentExempt(CLAIM_RECORD_SIZE) + 5_000n + 99_999n) / 100_000n) * 100_000n;
  const needed = rentExempt(claimerAtaSize(mint)) + rentExempt(CLAIM_RECORD_SIZE) + 5_000n;
  if (needed <= BUFFER_PER_CLAIM_DEFAULT) return BUFFER_PER_CLAIM_DEFAULT;
  return ((needed + 99_999n) / 100_000n) * 100_000n;
}

/** SOL, screened: nine decimals, no transfer fee. */
export const SOL_SCREENED: ScreenedMint = {tokenProgram: NATIVE_SOL, decimals: 9, fee: null, extensions: [], permanentDelegate: false, scaledUi: null};

/** Metaplex Core: an NFT drop's `token_program` (its `mint` is the collection). */
export const MPL_CORE_ID = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";
/** An NFT drop pays one Metaplex Core asset per claim instead of a token. */
export const isNftDrop = (tokenProgram: string) => tokenProgram === MPL_CORE_ID;
/** An NFT drop's buffer per claim: the asset's rent, the claim record's and two signatures. */
export const NFT_BUFFER_PER_CLAIM = 5_000_000n;
/** An NFT's name before " #<n>", at most (the program's MAX_NFT_NAME). */
export const MAX_NFT_NAME = 24;
