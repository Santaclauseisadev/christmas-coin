import {issueOneTapSignIn, issueSignIn, parseWallet} from "@/drops/auth";
import {claimerIp} from "@/drops/ip";
import {allowIp, dropsContext, json, nowSecs, readJson, TOO_MANY} from "@/drops/http";

/**
 * POST {wallet, purpose: "claim" | "manage" | "sleigh", dropId?, spawnId?}: a single-use nonce and
 * the exact Sign In With Solana message for the wallet to sign. "claim" binds the message to one drop
 * (`dropId`) or one sleigh drop (`spawnId`); "manage" is the admin sign-in; "sleigh" opens a sleigh
 * session. Valid 10 minutes, spent on first use.
 *
 * With `oneTap: true` and no wallet: the fields for the wallet's own one-tap sign-in (Wallet
 * Standard `solana:signIn`), which connects and signs in a single prompt.
 */
export async function POST(request: Request): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!allowIp("nonce", claimerIp(request.headers), 60)) return json({error: TOO_MANY}, 429);
  const b = (await readJson(request)) as {wallet?: unknown; purpose?: unknown; dropId?: unknown; spawnId?: unknown; oneTap?: unknown} | null;
  const oneTap = b?.oneTap === true;
  const wallet = oneTap ? null : parseWallet(b?.wallet);
  if (!oneTap && wallet === null) return json({error: "That is not a Solana wallet address."}, 400);
  const purpose = b?.purpose === "manage" ? "manage" : b?.purpose === "claim" ? "claim" : b?.purpose === "sleigh" ? "sleigh" : null;
  if (purpose === null) return json({error: "Say what the sign-in is for: claim, manage or sleigh."}, 400);
  let dropId: string | undefined;
  let spawnId: string | undefined;
  if (purpose === "claim" && b?.spawnId !== undefined) {
    const spawn = typeof b.spawnId === "string" && /^[0-9a-f-]{36}$/.test(b.spawnId) ? await ctx.store.getSpawn(b.spawnId) : null;
    if (spawn === null) return json({error: "There's no sleigh drop here."}, 404);
    spawnId = spawn.id;
  } else if (purpose === "claim") {
    const drop = typeof b?.dropId === "string" && /^\d{1,20}$/.test(b.dropId) ? await ctx.store.getDrop(b.dropId) : null;
    if (drop === null || drop.type === "sleigh_pot") return json({error: "There's no drop here."}, 404);
    dropId = drop.id;
  }
  if (oneTap) return json(await issueOneTapSignIn(ctx.store, {purpose, dropId, spawnId, domain: ctx.domain, origin: ctx.origin, now: nowSecs()}));
  return json(await issueSignIn(ctx.store, {wallet: wallet!, purpose, dropId, spawnId, domain: ctx.domain, origin: ctx.origin, now: nowSecs()}));
}
