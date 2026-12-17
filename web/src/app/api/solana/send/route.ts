import {Transaction} from "@solana/web3.js";
import {claimerIp} from "@/drops/ip";
import {allowIp, dropsContext, json, readJson, TOO_MANY} from "@/drops/http";

/**
 * POST {transaction}: sends a fully signed transaction through the server's RPC, for wallets that
 * sign without sending (mobile deeplinks). Only transactions that call the drops program are relayed.
 */
export async function POST(request: Request): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (ctx.conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  if (!allowIp("send", claimerIp(request.headers), 60)) return json({error: TOO_MANY}, 429);
  const b = (await readJson(request)) as {transaction?: unknown} | null;
  if (typeof b?.transaction !== "string" || b.transaction.length > 4_000) return json({error: "Give the signed transaction (base64)."}, 400);
  let tx: Transaction;
  try {
    tx = Transaction.from(Buffer.from(b.transaction, "base64"));
  } catch {
    return json({error: "That transaction can't be read."}, 400);
  }
  if (!tx.instructions.some((ix) => ix.programId.equals(ctx.program))) return json({error: "Only drop transactions are sent from here."}, 400);
  try {
    const signature = await ctx.conn.sendRawTransaction(tx.serialize(), {preflightCommitment: "confirmed", maxRetries: 5});
    return json({signature});
  } catch (e) {
    return json({error: `Solana refused the transaction: ${(e as Error).message.slice(0, 300)}`}, 400);
  }
}
