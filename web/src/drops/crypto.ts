/**
 * Keys derived from the drops root secret, each under its own label so one never opens another's
 * data: the admin session cookie, IP hashes, the sealed per-drop rotating-code secrets and NFT
 * collection keys.
 */
import {createCipheriv, createDecipheriv, createHash, createHmac, randomBytes} from "node:crypto";

const sub = (root: Buffer, label: string) => createHash("sha256").update(`${label}:`).update(root).digest();

/** AES-256-GCM: iv(12) | tag(16) | body, base64url. `aad` binds the box to its context. */
export function seal(root: Buffer, label: string, plain: Buffer, aad = ""): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", sub(root, label), iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}

export function unseal(root: Buffer, label: string, boxed: string, aad = ""): Buffer | null {
  try {
    const raw = Buffer.from(boxed, "base64url");
    if (raw.length < 29) return null;
    const d = createDecipheriv("aes-256-gcm", sub(root, label), raw.subarray(0, 12));
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
  } catch {
    return null;
  }
}

/** A drop's rotating-code secret, sealed for the database and bound to the drop id. */
export const sealCodeSecret = (root: Buffer, dropId: string, secret: Buffer) => seal(root, "xmas-drops-code-secret", secret, dropId);
export const openCodeSecret = (root: Buffer, dropId: string, boxed: string) => unseal(root, "xmas-drops-code-secret", boxed, dropId);
/** An NFT drop's collection keypair, sealed to its creation (it signs the creation, which may be rebuilt). */
export const sealCollectionKey = (root: Buffer, groupId: string, secret: Uint8Array) => seal(root, "xmas-drops-nft-collection", Buffer.from(secret), groupId);
export const openCollectionKey = (root: Buffer, groupId: string, boxed: string) => unseal(root, "xmas-drops-nft-collection", boxed, groupId);

/** An IP address as stored for rate limits: keyed, so the table alone does not give IPs back. */
export function ipHash(root: Buffer, ip: string): string {
  return createHmac("sha256", sub(root, "xmas-drops-ip")).update(ip).digest("hex").slice(0, 32);
}
