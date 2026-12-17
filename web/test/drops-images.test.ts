// @vitest-environment node
/** Drop pictures: re-encoded to a square 512 px WebP with no metadata, and only our Blob URLs accepted. */
import {describe, expect, it} from "vitest";
import sharp from "sharp";
import {isDropImageUrl} from "@/drops/image-url";
import {processDropImage} from "@/drops/images";

describe("drop pictures", () => {
  it("crops to a 512 px square WebP and drops EXIF (e.g. GPS)", async () => {
    const jpeg = await sharp({create: {width: 800, height: 400, channels: 3, background: "#c0392b"}})
      .withMetadata({exif: {IFD0: {Copyright: "secret place"}}})
      .jpeg()
      .toBuffer();
    const meta = await sharp(await processDropImage(jpeg)).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["webp", 512, 512]);
    expect(meta.exif).toBeUndefined();
  });

  it("accepts only this site's Blob picture URLs", () => {
    const sha = "a".repeat(64);
    expect(isDropImageUrl(`https://abc123.public.blob.vercel-storage.com/drops/${sha}.webp`)).toBe(true);
    expect(isDropImageUrl(`http://abc123.public.blob.vercel-storage.com/drops/${sha}.webp`)).toBe(false);
    expect(isDropImageUrl(`https://evil.example/drops/${sha}.webp`)).toBe(false);
    expect(isDropImageUrl(`https://abc123.public.blob.vercel-storage.com/other/${sha}.webp`)).toBe(false);
  });
});
