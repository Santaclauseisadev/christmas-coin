/**
 * The sleigh drop tweet: before claiming a sleigh drop, the holder posts on X about Christmas Coin
 * and pastes the post's link. It passes when:
 *
 *   - it is a real post by the X account the person signed in with,
 *   - it mentions the coin: the ticker as a cashtag ($XMAS) or the contract address,
 *   - it was posted today (UTC, the day of the sleigh pot), and not before,
 *   - it hasn't already been used for another sleigh drop.
 *
 * X is asked with the person's own X sign-in (`GET /2/tweets/:id`). If that read isn't available
 * (the API plan, a rate limit), X's public embed endpoint is used instead, matching the author by
 * handle. A post that can't be read either way doesn't pass, and the person can try again.
 */

const X_EPOCH_MS = 1_288_834_974_657n;
const UA = "christmas-coin-drops";

/** The post id (and the handle, when the link has one) from a link or a bare id; null if neither. */
export function parseTweetRef(input: unknown): {id: string; handle: string | null} | null {
  if (typeof input !== "string") return null;
  const t = input.trim();
  if (/^\d{10,25}$/.test(t)) return {id: t, handle: null};
  const m = /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{10,25})(?:[/?#].*)?$/i.exec(t);
  if (m === null) return null;
  const handle = /^i(\/web)?$/i.test(m[1]!) ? null : m[1]!;
  return {id: m[2]!, handle};
}

/** When a post was made, read from its id (X ids carry their time). */
export function tweetTime(id: string): number {
  return Number(((BigInt(id) >> 22n) + X_EPOCH_MS) / 1000n);
}

/** Whether the text names the coin: the cashtag ($XMAS, any case) or the contract address. */
export function mentionsCoin(text: string, symbol: string, mint: string | null): boolean {
  const tag = new RegExp(`\\$${symbol.replace(/[^A-Za-z0-9]/g, "")}(?![A-Za-z0-9_])`, "i");
  return tag.test(text) || (mint !== null && mint !== "" && text.includes(mint));
}

export interface TweetFacts {
  readonly authorId: string | null;
  readonly authorHandle: string | null;
  readonly text: string;
}

export type TweetRead = (id: string, token: string) => Promise<TweetFacts | {missing: true} | {error: string}>;

/** The post through the X API, with the person's own token. */
export const readTweetApi: TweetRead = async (id, token) => {
  try {
    const r = await fetch(`https://api.x.com/2/tweets/${id}?tweet.fields=author_id,note_tweet&expansions=author_id&user.fields=username`, {
      headers: {authorization: `Bearer ${token}`, accept: "application/json", "user-agent": UA},
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (r.status === 404) return {missing: true};
    if (r.status !== 200) return {error: `X answered ${r.status}`};
    const b = (await r.json()) as {data?: {author_id?: string; text?: string; note_tweet?: {text?: string}}; includes?: {users?: {id: string; username: string}[]}; errors?: unknown[]};
    if (b.data === undefined) return b.errors ? {missing: true} : {error: "X's answer was incomplete"};
    const author = b.includes?.users?.find((u) => u.id === b.data!.author_id);
    return {authorId: b.data.author_id ?? null, authorHandle: author?.username ?? null, text: b.data.note_tweet?.text ?? b.data.text ?? ""};
  } catch {
    return {error: "X unreachable"};
  }
};

const ENTITIES: Record<string, string> = {"&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&nbsp;": " "};

/** The post through X's public embed endpoint (no token; the author by handle only). */
export const readTweetEmbed: TweetRead = async (id) => {
  try {
    const r = await fetch(`https://publish.twitter.com/oembed?omit_script=1&dnt=true&url=${encodeURIComponent(`https://x.com/i/status/${id}`)}`, {
      headers: {accept: "application/json", "user-agent": UA},
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (r.status === 404) return {missing: true};
    if (r.status !== 200) return {error: `X answered ${r.status}`};
    const b = (await r.json()) as {author_url?: string; html?: string};
    const handle = /(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/?$/i.exec(b.author_url ?? "")?.[1] ?? null;
    const para = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(b.html ?? "")?.[1] ?? "";
    const text = para
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&(?:amp|lt|gt|quot|#39|#x27|nbsp);/g, (e) => ENTITIES[e] ?? e)
      .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
    return {authorId: null, authorHandle: handle, text};
  } catch {
    return {error: "X unreachable"};
  }
};

export interface TweetCheck {
  readonly input: unknown;
  /** The signed-in X account. */
  readonly xId: string;
  readonly xHandle: string | null;
  readonly token: string;
  /** The post must be made at or after this time (the start of the pot's day). */
  readonly notBefore: number;
  readonly now: number;
  readonly symbol: string;
  readonly mint: string | null;
  readonly readApi?: TweetRead;
  readonly readEmbed?: TweetRead;
}

export type TweetVerdict = {ok: true; id: string; at: number} | {ok: false; message: string; retry: boolean};

const bad = (message: string, retry = false): TweetVerdict => ({ok: false, message, retry});

export async function checkTweet(c: TweetCheck): Promise<TweetVerdict> {
  const ref = parseTweetRef(c.input);
  if (ref === null) return bad("Paste the link to your post on X (it looks like x.com/you/status/123…).");
  const at = tweetTime(ref.id);
  if (at < c.notBefore) return bad("That post is from before today. Post a new one today and paste its link.");
  if (at > c.now + 120) return bad("That post's link doesn't look right. Copy it again from X.");
  const sameHandle = (h: string | null) => h !== null && c.xHandle !== null && h.toLowerCase() === c.xHandle.toLowerCase();
  if (ref.handle !== null && c.xHandle !== null && !sameHandle(ref.handle)) return bad(`That post is by @${ref.handle}. Post from @${c.xHandle}, the X account you signed in with.`);

  let facts: TweetFacts | null = null;
  const api = await (c.readApi ?? readTweetApi)(ref.id, c.token);
  if ("missing" in api) return bad("X can't find that post. Check the link, and that the post is public.");
  if ("error" in api) {
    const embed = await (c.readEmbed ?? readTweetEmbed)(ref.id, c.token);
    if ("missing" in embed) return bad("X can't find that post. Check the link, and that the post is public.");
    if ("error" in embed) return bad("X couldn't be reached to read your post. Try again in a minute.", true);
    facts = embed;
  } else facts = api;

  const byYou = facts.authorId !== null ? facts.authorId === c.xId : sameHandle(facts.authorHandle);
  if (!byYou) return bad(`That post isn't by ${c.xHandle ? `@${c.xHandle}` : "the X account you signed in with"}.`);
  if (!mentionsCoin(facts.text, c.symbol, c.mint)) return bad(`Your post needs $${c.symbol} or the coin's contract address in it.`);
  return {ok: true, id: ref.id, at};
}

export type RecentRead = (xId: string, token: string, sinceSecs: number) => Promise<{id: string; text: string}[] | {error: string}>;

/** The person's own recent posts (newest first), through the X API with their token. */
export const readRecentApi: RecentRead = async (xId, token, sinceSecs) => {
  try {
    const since = new Date(sinceSecs * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const r = await fetch(`https://api.x.com/2/users/${xId}/tweets?max_results=10&exclude=retweets&tweet.fields=note_tweet&start_time=${since}`, {
      headers: {authorization: `Bearer ${token}`, accept: "application/json", "user-agent": UA},
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (r.status !== 200) return {error: `X answered ${r.status}`};
    const b = (await r.json()) as {data?: {id: string; text?: string; note_tweet?: {text?: string}}[]};
    return (b.data ?? []).map((t) => ({id: t.id, text: t.note_tweet?.text ?? t.text ?? ""}));
  } catch {
    return {error: "X unreachable"};
  }
};

/**
 * Finds today's post about the coin on the person's own X account, without a link: their recent
 * posts, newest first, that name the coin. `null` when X won't list them (the person can paste the
 * link instead); an empty list when none qualifies yet.
 */
export async function findRecentTweets(c: Omit<TweetCheck, "input" | "readApi" | "readEmbed"> & {readRecent?: RecentRead}): Promise<{id: string; at: number}[] | null> {
  const got = await (c.readRecent ?? readRecentApi)(c.xId, c.token, c.notBefore);
  if ("error" in got) return null;
  return got
    .filter((t) => /^\d{10,25}$/.test(t.id) && mentionsCoin(t.text, c.symbol, c.mint))
    .map((t) => ({id: t.id, at: tweetTime(t.id)}))
    .filter((t) => t.at >= c.notBefore && t.at <= c.now + 120);
}

/** The post X opens for the person to edit and send. */
export function tweetIntent(symbol: string, mint: string | null, site: string): string {
  const text = `I'm out hunting a Christmas Coin sleigh drop 🛷🎄 $${symbol}${mint ? `\n\nCA: ${mint}` : ""}\n\n${site}`;
  return `https://x.com/intent/post?text=${encodeURIComponent(text)}`;
}
