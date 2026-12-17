import type {NextRequest} from "next/server";
import {adminWallet, dropsContext, json, NOT_THIS_SITE, sameSite} from "@/drops/http";
import {blobConfigured, MAX_UPLOAD_BYTES, processDropImage, storeDropImage} from "@/drops/images";

/**
 * POST (the picture's bytes as the body): admins only. Stores a drop's picture for the wizard and
 * answers its public URL. The picture is re-encoded to a 512 px square WebP with every byte that
 * isn't a pixel dropped (`drops/images.ts`); the original is never kept.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const wallet = adminWallet(request, ctx);
  if (wallet instanceof Response) return wallet;
  if (!blobConfigured()) return json({error: "Pictures can't be stored here: BLOB_READ_WRITE_TOKEN is not set on the server."}, 503);
  const size = Number(request.headers.get("content-length") ?? "0");
  if (size > MAX_UPLOAD_BYTES) return json({error: "That picture is too big (8 MB at most)."}, 413);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_UPLOAD_BYTES) return json({error: "That picture is too big (8 MB at most)."}, 413);
  let webp: Uint8Array;
  try {
    webp = await processDropImage(bytes);
  } catch {
    return json({error: "That picture couldn't be read. Use a JPG, PNG or WebP."}, 400);
  }
  try {
    return json({url: await storeDropImage(webp)});
  } catch (e) {
    return json({error: `The picture couldn't be stored just now (${(e as Error).message}). Try again.`}, 503);
  }
}
