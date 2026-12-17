import type {NextRequest} from "next/server";
import {currentRotatingCode, qrPayload} from "@/drops/codes";
import {openCodeSecret} from "@/drops/crypto";
import {adminDrop, dropsContext, json, nowSecs} from "@/drops/http";

/**
 * GET: admins only. The rotating code for the event screen: the code, its QR link, and the seconds
 * until it changes. The per-drop secret never leaves the server.
 */
export async function GET(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const own = await adminDrop(request, ctx, (await params).id);
  if (own instanceof Response) return own;
  const drop = own.drop;
  if (drop.codeKind !== "rotating" || drop.rotatingSecret === null) return json({error: "This drop doesn't use a rotating code."}, 409);
  const secret = openCodeSecret(ctx.root, drop.id, drop.rotatingSecret);
  if (secret === null) return json({error: "The code can't be shown right now."}, 503);
  const {code, secondsLeft} = currentRotatingCode(secret, nowSecs());
  return json({code, url: qrPayload(ctx.origin, drop.id, code), secondsLeft});
}
