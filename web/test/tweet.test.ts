import {describe, expect, it} from "vitest";
import {checkTweet, mentionsCoin, parseTweetRef, tweetTime, type TweetRead} from "@/drops/tweet";

// An id made at a known time: (ms - X epoch) << 22.
const idAt = (secs: number) => ((BigInt(secs * 1000) - 1_288_834_974_657n) << 22n).toString();
const NOW = 1_797_500_000;
const DAY = NOW - (NOW % 86_400);
const MINT = "2x9C6s2JA8FSYD5XPhVztLC9XUKXDZyRTqZ8VjUZ6fr4";

const api =
  (facts: {authorId?: string; text: string} | "missing" | "error"): TweetRead =>
  async () =>
    facts === "missing" ? {missing: true} : facts === "error" ? {error: "402"} : {authorId: facts.authorId ?? "42", authorHandle: "santa", text: facts.text};

const base = {xId: "42", xHandle: "Santa", token: "t", notBefore: DAY, now: NOW, symbol: "XMAS", mint: MINT};

describe("sleigh drop posts on X", () => {
  it("reads post links and ids, and the time inside an id", () => {
    expect(parseTweetRef("https://x.com/santa/status/1868000000000000000?s=20")).toEqual({id: "1868000000000000000", handle: "santa"});
    expect(parseTweetRef("twitter.com/i/web/status/1868000000000000000")).toEqual({id: "1868000000000000000", handle: null});
    expect(parseTweetRef("1868000000000000000")).toEqual({id: "1868000000000000000", handle: null});
    expect(parseTweetRef("https://evil.com/santa/status/1868000000000000000")).toBeNull();
    expect(tweetTime(idAt(NOW))).toBe(NOW);
  });

  it("knows the cashtag or the contract address", () => {
    expect(mentionsCoin("hunting $xmas today", "XMAS", MINT)).toBe(true);
    expect(mentionsCoin(`CA ${MINT}`, "XMAS", MINT)).toBe(true);
    expect(mentionsCoin("xmas is near", "XMAS", MINT)).toBe(false);
    expect(mentionsCoin("$XMASS moon", "XMAS", MINT)).toBe(false);
  });

  it("passes a post by you, made today, naming the coin", async () => {
    const id = idAt(NOW - 60);
    expect(await checkTweet({...base, input: `https://x.com/santa/status/${id}`, readApi: api({text: "sleigh time $XMAS"})})).toEqual({ok: true, id, at: NOW - 60});
  });

  it("refuses old posts, someone else's, ones without the coin, and missing ones", async () => {
    expect(await checkTweet({...base, input: idAt(DAY - 10), readApi: api({text: "$XMAS"})})).toMatchObject({ok: false, message: expect.stringMatching(/before today/)});
    expect(await checkTweet({...base, input: `https://x.com/grinch/status/${idAt(NOW)}`, readApi: api({text: "$XMAS"})})).toMatchObject({ok: false, message: expect.stringMatching(/@grinch/)});
    expect(await checkTweet({...base, input: idAt(NOW), readApi: api({authorId: "99", text: "$XMAS"})})).toMatchObject({ok: false, message: expect.stringMatching(/isn't by @Santa/)});
    expect(await checkTweet({...base, input: idAt(NOW), readApi: api({text: "merry christmas"})})).toMatchObject({ok: false, message: expect.stringMatching(/\$XMAS/)});
    expect(await checkTweet({...base, input: idAt(NOW), readApi: api("missing")})).toMatchObject({ok: false, retry: false});
    expect(await checkTweet({...base, input: "not a link", readApi: api({text: "$XMAS"})})).toMatchObject({ok: false});
  });

  it("falls back to X's embed when the API can't be used, matching the author by handle", async () => {
    const embed = (handle: string): TweetRead => async () => ({authorId: null, authorHandle: handle, text: `CA: ${MINT}`});
    expect(await checkTweet({...base, input: idAt(NOW), readApi: api("error"), readEmbed: embed("santa")})).toMatchObject({ok: true});
    expect(await checkTweet({...base, input: idAt(NOW), readApi: api("error"), readEmbed: embed("someoneelse")})).toMatchObject({ok: false});
    expect(await checkTweet({...base, input: idAt(NOW), readApi: api("error"), readEmbed: api("error")})).toMatchObject({ok: false, retry: true});
  });
});

describe("finding today's post on the person's account", () => {
  it("picks today's posts naming the coin, and says when X won't list them", async () => {
    const {findRecentTweets} = await import("@/drops/tweet");
    const today = idAt(NOW - 30);
    const old = idAt(DAY - 30);
    const off = idAt(NOW - 10);
    const readRecent = async () => [
      {id: off, text: "merry christmas"},
      {id: today, text: "sleigh $XMAS"},
      {id: old, text: "$XMAS yesterday"},
    ];
    expect(await findRecentTweets({...base, readRecent})).toEqual([{id: today, at: NOW - 30}]);
    expect(await findRecentTweets({...base, readRecent: async () => ({error: "402"})})).toBeNull();
  });
});
