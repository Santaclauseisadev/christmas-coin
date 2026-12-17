/**
 * A drop's picture: uploaded by an admin in the wizard, shown as its pin on the map and on its claim
 * page, and (for NFT drops) as the NFT's image. Re-encoded to a square WebP, which drops every byte
 * that isn't a pixel (EXIF, GPS, ICC, payloads), then stored in Vercel Blob under its own SHA-256,
 * so the same picture is one file. Server only.
 */
import {createHash} from "node:crypto";
import sharp from "sharp";

export const DROP_IMAGE_SIZE = 512;
/** Larger uploads are refused before decoding. */
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export async function processDropImage(bytes: Uint8Array): Promise<Uint8Array> {
  const out = await sharp(bytes, {limitInputPixels: 40_000_000, failOn: "error"})
    .rotate()
    .resize(DROP_IMAGE_SIZE, DROP_IMAGE_SIZE, {fit: "cover", position: "attention"})
    .webp({quality: 84})
    .toBuffer();
  return new Uint8Array(out);
}

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Whether pictures can be stored here (the Blob store's token is set). */
export const blobConfigured = (env: Readonly<Record<string, string | undefined>> = process.env) => Boolean(env.BLOB_READ_WRITE_TOKEN?.trim());

/** Stores a processed picture publicly and answers its URL. */
export async function storeDropImage(webp: Uint8Array): Promise<string> {
  const {put} = await import("@vercel/blob");
  const blob = await put(`drops/${sha256Hex(webp)}.webp`, Buffer.from(webp), {
    access: "public",
    contentType: "image/webp",
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 365 * 86_400,
  });
  return blob.url;
}

/** A stored picture's bytes (for the NFT upload), or null if it can't be fetched. */
export async function fetchDropImage(url: string): Promise<Uint8Array | null> {
  try {
    const r = await fetch(url, {signal: AbortSignal.timeout(15_000), cache: "no-store"});
    if (!r.ok) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    return bytes.length > 0 && bytes.length <= MAX_UPLOAD_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

export {isDropImageUrl} from "./image-url";
