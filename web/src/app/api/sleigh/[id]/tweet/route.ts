import type {NextRequest} from "next/server";
import {allowIp, dropsContext, json, NOT_THIS_SITE, nowSecs, readJson, sameSite, TOO_MANY} from "@/drops/http";
import {claimerIp} from "@/drops/ip";
import {publicSpawn} from "@/drops/sleigh-flow";
import {SIGN_IN_SLEIGH, sleighWallet, xSessionOf} from "@/drops/sleigh-http";
import {checkTweet, findRecentTweets} from "@/drops/tweet";
import {xFacts} from "@/drops/x";

/**
 * POST {url?}: without a link, today's post is looked for on the signed-in X account; or the link to the holder's post on X about the coin, for this sleigh drop. It passes
 * when the post is by the signed-in X account, made today, mentions $XMAS or the contract address,
 * and wasn't used for another sleigh drop (`tweet.ts`). Then the drop can be claimed.
 */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  if (!allowIp("sleigh-tweet", claimerIp(request.headers), 30)) return json({error: TOO_MANY}, 429);
  const wallet = sleighWallet(request, ctx.root);
  if (wallet === null) return json({error: SIGN_IN_SLEIGH}, 401);
  const {id} = await params;
  const now = nowSecs();
  await ctx.store.expireSpawns(now);
  const spawn = /^[0-9a-f-]{36}$/.test(id) ? await ctx.store.getSpawn(id) : null;
  if (spawn === null || spawn.wallet !== wallet) return json({error: "There's no sleigh drop here."}, 404);
  if (spawn.status !== "active") return json({error: "This sleigh drop isn't open any more."}, 410);
  if ((spawn.tweetId ?? null) !== null) return json({spawn: publicSpawn(spawn)});
  const xs = xSessionOf(request);
  if (xs === null) return json({error: "Sign in with X first, with the account you posted from."}, 401);
  const facts = await xFacts(xs.token, xs.id);
  if ("error" in facts) return json({error: "X couldn't confirm your account just now. Try again in a minute.", retry: true}, 503);
  const pot = await ctx.store.getDrop(spawn.potDropId);
  const b = (await readJson(request)) as {url?: unknown} | null;
  const facts4 = {
    xId: facts.id,
    xHandle: facts.username ?? null,
    token: xs.token,
    notBefore: pot?.opensAt ?? spawn.createdAt - 86_400,
    now,
    symbol: (process.env.NEXT_PUBLIC_TOKEN_SYMBOL ?? "").trim() || "XMAS",
    mint: (process.env.NEXT_PUBLIC_TOKEN_MINT ?? "").trim() || null,
  };
  // No link: look for today's post on their own X account.
  if (typeof b?.url !== "string" || b.url.trim() === "") {
    const found = await findRecentTweets(facts4);
    if (found === null) return json({error: "X wouldn't show your recent posts just now. Paste the link to your post instead.", needLink: true}, 503);
    for (const t of found) if (await ctx.store.setSpawnTweet(spawn.id, t.id, t.at, now)) return json({spawn: publicSpawn((await ctx.store.getSpawn(spawn.id)) ?? spawn)});
    return json({error: `No post from @${facts.username ?? "you"} today with $${facts4.symbol} or the contract address yet. Post it, wait a few seconds, then check again.`}, 404);
  }
  const v = await checkTweet({...facts4, input: b.url});
  if (!v.ok) return json({error: v.message, retry: v.retry}, v.retry ? 503 : 400);
  if (!(await ctx.store.setSpawnTweet(spawn.id, v.id, v.at, now))) return json({error: "That post was already used for a sleigh drop. Make a new post."}, 409);
  const fresh = await ctx.store.getSpawn(spawn.id);
  return json({spawn: publicSpawn(fresh ?? spawn)});
}
