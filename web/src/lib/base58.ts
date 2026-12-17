/** Base58 (Bitcoin alphabet), as Solana writes keys and signatures. Pure, browser and server. */

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return "1".repeat(zeros) + digits.reverse().map((d) => ALPHABET[d]).join("");
}

/** Null when the text is not base58. */
export function base58Decode(text: string): Uint8Array | null {
  if (text.length === 0) return new Uint8Array();
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros++;
  const bytes: number[] = [];
  for (let i = zeros; i < text.length; i++) {
    const v = INDEX.get(text[i]!);
    if (v === undefined) return null;
    let carry = v;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...bytes.reverse()]);
}

/** A Solana secret key from env text: base58, or a JSON array of 64 bytes. Null if neither. */
export function parseSolanaSecret(text: string | undefined): Uint8Array | null {
  const t = text?.trim() ?? "";
  if (t === "") return null;
  if (t.startsWith("[")) {
    try {
      const a = JSON.parse(t) as unknown;
      if (!Array.isArray(a) || a.length !== 64 || !a.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) return null;
      return Uint8Array.from(a as number[]);
    } catch {
      return null;
    }
  }
  const b = base58Decode(t);
  return b !== null && b.length === 64 ? b : null;
}
