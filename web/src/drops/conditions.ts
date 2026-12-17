/**
 * Who may claim a drop: conditions the team sets in the wizard, fixed once the drop is created, all
 * of which must pass.
 *
 *   hold       at least `minimum` (raw units) of a token (Christmas Coin: every drop has this
 *              one). `claim`: held when claiming. `snapshot`: held when the drop went live as
 *              well (buying in to claim doesn't work). The claim checks the balance at that
 *              moment in both modes, and the payout worker checks again just before paying.
 *   xOnly      a verified X account (30+ days old, 10+ followers) is required.
 *   allowlist  only these wallets (pasted or from a CSV, e.g. a previous drop's export).
 *
 * Pure: parsing, the public summary, and the decision given the facts.
 */

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** A Solana address, trimmed; null if it isn't one. */
function address(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return BASE58.test(t) ? t : null;
}
/** An allowlist this long is plenty for a drop and still cheap to store. */
export const MAX_ALLOWLIST = 20_000;

export interface Conditions {
  readonly hold: {readonly mint: string; readonly minimum: string; readonly mode: "snapshot" | "claim"; readonly minUsd?: number} | null;
  readonly xOnly: boolean;
  readonly allowlist: readonly string[] | null;
}

export const NO_CONDITIONS: Conditions = {hold: null, xOnly: false, allowlist: null};

export const hasConditions = (c: Conditions | PublicConditions) => c.hold !== null || c.xOnly || (c.allowlist !== null && c.allowlist !== false);

/** Reads the wizard's `conditions` (absent = anyone). Every problem is listed for the team. */
export function parseConditions(raw: unknown): {ok: true; value: Conditions} | {ok: false; errors: string[]} {
  if (raw === undefined || raw === null) return {ok: true, value: NO_CONDITIONS};
  const b = raw as Record<string, unknown>;
  const errors: string[] = [];
  let hold: Conditions["hold"] = null;
  if (b.hold !== undefined && b.hold !== null) {
    const h = b.hold as Record<string, unknown>;
    const mint = address(h.mint) ?? "";
    const minimum = typeof h.minimum === "string" && /^[1-9]\d{0,19}$/.test(h.minimum) ? h.minimum : null;
    const mode = h.mode === "claim" ? "claim" : h.mode === undefined || h.mode === "snapshot" ? "snapshot" : null;
    if (mint === "") errors.push("Give the token holders must hold.");
    if (minimum === null) errors.push("Give how much of it holders need, above zero.");
    if (mode === null) errors.push("Say when holding counts: when the drop goes live, or when claiming.");
    if (mint !== "" && minimum !== null && mode !== null) hold = {mint, minimum, mode};
  }
  let allowlist: string[] | null = null;
  if (b.allowlist !== undefined && b.allowlist !== null) {
    const list = Array.isArray(b.allowlist) ? (b.allowlist as unknown[]) : [];
    const parsed = list.map(address);
    const bad = parsed.filter((w) => w === null);
    const clean = [...new Set(parsed.filter((w): w is string => w !== null))];
    if (bad.length > 0) errors.push(`${bad.length} of the allowlist's entries aren't Solana wallet addresses.`);
    if (clean.length === 0 && bad.length === 0) errors.push("The allowlist is empty. Add wallets, or leave it off.");
    if (clean.length > MAX_ALLOWLIST) errors.push(`An allowlist holds at most ${MAX_ALLOWLIST.toLocaleString("en-US")} wallets.`);
    allowlist = clean;
  }
  if (errors.length > 0) return {ok: false, errors};
  return {ok: true, value: {hold, xOnly: b.xOnly === true, allowlist}};
}

/** What the public sees: the rules, not the allowlist itself. */
export interface PublicConditions {
  readonly hold: Conditions["hold"];
  readonly xOnly: boolean;
  readonly allowlist: boolean;
}

export const publicConditions = (c: Conditions): PublicConditions => ({hold: c.hold, xOnly: c.xOnly, allowlist: c.allowlist !== null});

/** The facts a decision needs about one wallet. */
export interface ClaimerFacts {
  /** In the drop's snapshot of holders (snapshot mode); null when the snapshot isn't taken yet. */
  readonly inSnapshot: boolean | null;
  /** The wallet's balance of the hold token now (claim mode); null when unknown. */
  readonly balance: bigint | null;
  readonly xVerified: boolean;
  readonly onAllowlist: boolean;
}

export type ConditionCheck = {ok: true} | {ok: false; reason: string; wait?: boolean};

/** Every condition must pass; the first that doesn't says why, in words for the claimer. */
export function checkConditions(c: PublicConditions, f: ClaimerFacts, holdLabel: string): ConditionCheck {
  if (c.allowlist && !f.onAllowlist) return {ok: false, reason: "This drop is only for wallets on the team's list, and this one isn't on it."};
  if (c.xOnly && !f.xVerified) return {ok: false, reason: "This drop is only for verified X accounts (30+ days old, 10+ followers). Verify with X, then try again."};
  if (c.hold !== null) {
    if (c.hold.mode === "snapshot") {
      if (f.inSnapshot === null) return {ok: false, reason: "The list of holders for this drop is still being made. Try again in a minute.", wait: true};
      if (!f.inSnapshot) return {ok: false, reason: `This drop is for wallets that held ${holdLabel} when it went live, and this one didn't.`};
      if (f.balance !== null && f.balance < BigInt(c.hold.minimum)) return {ok: false, reason: `This drop is for wallets holding ${holdLabel}. Hold at least that much, then try again.`};
    } else {
      if (f.balance === null) return {ok: false, reason: "Your token balance couldn't be read just now. Try again in a minute.", wait: true};
      if (f.balance < BigInt(c.hold.minimum)) return {ok: false, reason: `This drop is for wallets holding ${holdLabel}. Hold at least that much, then try again.`};
    }
  }
  return {ok: true};
}
