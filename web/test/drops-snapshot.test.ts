// @vitest-environment node
/** The holder snapshot: Helius's token index (pages of 1,000), summing a wallet's accounts. */
import {afterEach, describe, expect, it, vi} from "vitest";
import {Connection, Keypair, PublicKey} from "@solana/web3.js";
import {holdersAtLeast} from "@/drops/snapshot";

afterEach(() => vi.unstubAllGlobals());

describe("holdersAtLeast on Helius", () => {
  it("reads every page and sums each owner's accounts", async () => {
    const mint = Keypair.generate().publicKey.toBase58();
    const owners = Array.from({length: 1_001}, (_, i) => `Owner${i}`);
    const pages: Record<number, {owner: string; amount: number}[]> = {
      1: owners.slice(0, 1_000).map((o, i) => ({owner: o, amount: i === 0 ? 400 : 10})),
      2: [
        {owner: owners[1_000]!, amount: 2_000},
        {owner: owners[0]!, amount: 700},
      ],
    };
    const calls: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init: {body: string}) => {
        const p = JSON.parse(init.body).params as {page: number};
        calls.push(p.page);
        return Response.json({result: {token_accounts: pages[p.page] ?? []}});
      }),
    );
    const conn = new Connection("https://devnet.helius-rpc.com/?api-key=x");
    vi.spyOn(conn, "getAccountInfo").mockResolvedValue({owner: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), data: Buffer.alloc(82), executable: false, lamports: 1});
    const got = await holdersAtLeast(conn, mint, 1_000n);
    expect(calls).toEqual([1, 2]);
    expect(got.sort()).toEqual(["Owner0", "Owner1000"]);
  });
});
