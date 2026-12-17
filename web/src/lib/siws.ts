/**
 * Sign In With Solana messages: the same plain-language layout wallets show for Ethereum sign-ins,
 * with "your Solana account" and a base58 address. Pure: built on the server, parsed on the server,
 * signed in the browser.
 */

export interface SiwsFields {
  readonly domain: string;
  /** Base58. */
  readonly address: string;
  readonly statement: string;
  readonly uri: string;
  /** Left out: a wallet set to another network refuses a message naming a different chain. */
  readonly chainId?: string;
  readonly nonce: string;
  readonly issuedAt: Date;
  readonly expirationTime: Date;
}

const HEADER = " wants you to sign in with your Solana account:";

export function createSiwsMessage(f: SiwsFields): string {
  return [
    `${f.domain}${HEADER}`,
    f.address,
    "",
    f.statement,
    "",
    `URI: ${f.uri}`,
    "Version: 1",
    ...(f.chainId === undefined ? [] : [`Chain ID: ${f.chainId}`]),
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt.toISOString()}`,
    `Expiration Time: ${f.expirationTime.toISOString()}`,
  ].join("\n");
}

export interface ParsedSiws {
  readonly domain: string | undefined;
  readonly address: string | undefined;
  readonly statement: string | undefined;
  readonly nonce: string | undefined;
  readonly issuedAt: Date | undefined;
  readonly expirationTime: Date | undefined;
}

/** Reads the fields back; anything missing or malformed is undefined, never guessed. */
export function parseSiwsMessage(message: string): ParsedSiws {
  const lines = message.split("\n");
  const first = lines[0] ?? "";
  const domain = first.endsWith(HEADER) ? first.slice(0, -HEADER.length) : undefined;
  const address = lines[1] && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(lines[1]) ? lines[1] : undefined;
  const statement = lines[2] === "" && lines[4] === "" ? lines[3] : undefined;
  const field = (name: string) => lines.slice(5).find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
  const date = (v: string | undefined) => {
    if (v === undefined) return undefined;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? undefined : d;
  };
  const nonce = field("Nonce");
  return {
    domain: domain || undefined,
    address,
    statement,
    nonce: nonce && /^[A-Za-z0-9]{8,}$/.test(nonce) ? nonce : undefined,
    issuedAt: date(field("Issued At")),
    expirationTime: date(field("Expiration Time")),
  };
}
