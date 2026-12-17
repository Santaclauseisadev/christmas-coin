/**
 * Only pictures this site stored may be a drop's image: a public Vercel Blob URL under `drops/`,
 * named by the picture's SHA-256 (`images.ts`). No sharp here, so it is safe to import anywhere.
 */
export const isDropImageUrl = (u: unknown): u is string =>
  typeof u === "string" && u.length <= 300 && /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/drops\/[0-9a-f]{64}\.webp$/.test(u);
