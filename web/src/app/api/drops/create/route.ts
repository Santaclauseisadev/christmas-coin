import type {NextRequest} from "next/server";
import {allowedDelegateMints, quoteKeypair, solanaRpcUrl} from "@/drops/config";
import {prepareCreate} from "@/drops/create";
import {adminWallet, dropsContext, json, liveChainReads, NOT_THIS_SITE, nowSecs, readJson, sameSite} from "@/drops/http";
import {fetchDropImage} from "@/drops/images";

/**
 * POST: admins only. A new drop (the wizard's request: one or more places, one to three prizes, a
 * picture, conditions) or a rebuild of a pending one ({groupId}, or {dropId} of any of its rows).
 * Answers the `create_drop` transactions, co-signed by the quote key, for the admin's wallet to
 * sign and send in order; then POST /api/drops/confirm.
 *
 * NFT prizes: the picture and the NFTs' metadata are stored permanently on Arweave through Irys,
 * paid by the quote key (Irys's devnet on devnet).
 */
export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const wallet = adminWallet(request, ctx);
  if (wallet instanceof Response) return wallet;
  const quoteKey = quoteKeypair();
  if (quoteKey === null) return json({error: "XMAS_DROPS_QUOTE_KEY is not set on the server."}, 503);
  if (ctx.conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  const rpc = solanaRpcUrl();
  const allowed = allowedDelegateMints();
  const r = await prepareCreate(await readJson(request), {
    store: ctx.store,
    chain: liveChainReads(ctx.conn, ctx.program),
    creator: wallet,
    nowSecs: nowSecs(),
    root: ctx.root,
    program: ctx.program,
    quoteKey,
    allowDelegate: (m) => allowed.has(m),
    coinMint: process.env.NEXT_PUBLIC_TOKEN_MINT?.trim() || null,
    nftUpload: async (imageUrl, meta) => {
      const image = await fetchDropImage(imageUrl);
      if (image === null || rpc === null) throw new Error("the drop's picture is missing");
      const {uploadNft} = await import("@/drops/arweave");
      return uploadNft({key: quoteKey, rpc, devnet: !/mainnet/i.test(rpc) && process.env.NEXT_PUBLIC_SOLANA_CLUSTER !== "mainnet-beta", image, meta});
    },
  }).catch((e: Error) => ({ok: false as const, status: 503, errors: [`Solana couldn't be read just now (${e.message}). Try again.`]}));
  return r.ok ? json(r.value) : json({error: r.errors.join(" "), errors: r.errors}, r.status);
}
