/**
 * Shared test fixtures: a software passkey (a genuine ES256 WebAuthn authenticator, so the
 * @simplewebauthn checks really run), an Ed25519 wallet that signs messages, a drop row, GPS
 * readings and IP facts.
 */
import {createHash, generateKeyPairSync, randomBytes, sign, type KeyObject} from "node:crypto";
import {base58Encode} from "@/lib/base58";
import type {IpFacts} from "@/drops/network";
import type {Reading} from "@/drops/checks";
import type {DropRow} from "@/drops/store";

/* --- minimal CBOR (what an authenticator writes) ---------------------------------------------- */

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

function head(major: number, len: number): Buffer {
  if (len < 24) return Buffer.from([(major << 5) | len]);
  if (len < 256) return Buffer.from([(major << 5) | 24, len]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(len, 1);
  return b;
}

export function cbor(v: Cbor): Buffer {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  const parts: Buffer[] = [head(5, v.size)];
  for (const [k, x] of v) parts.push(cbor(k), cbor(x));
  return Buffer.concat(parts);
}

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");

/** A phone's platform authenticator holding one ES256 passkey. */
export class SoftPasskey {
  readonly credId = randomBytes(32);
  readonly #key: KeyObject;
  readonly #pub: {x: Buffer; y: Buffer};
  counter = 0;

  constructor(readonly rpID: string, readonly origin: string) {
    const {privateKey, publicKey} = generateKeyPairSync("ec", {namedCurve: "P-256"});
    this.#key = privateKey;
    const jwk = publicKey.export({format: "jwk"});
    this.#pub = {x: Buffer.from(jwk.x!, "base64url"), y: Buffer.from(jwk.y!, "base64url")};
  }

  get id(): string {
    return b64u(this.credId);
  }

  #rpHash() {
    return createHash("sha256").update(this.rpID).digest();
  }

  register(challenge: string, opts: {origin?: string} = {}) {
    const clientData = Buffer.from(JSON.stringify({type: "webauthn.create", challenge, origin: opts.origin ?? this.origin, crossOrigin: false}));
    const cose = cbor(new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, this.#pub.x], [-3, this.#pub.y]]));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.credId.length);
    const count = Buffer.alloc(4);
    const authData = Buffer.concat([this.#rpHash(), Buffer.from([0x45]), count, Buffer.alloc(16), len, this.credId, cose]);
    const attestationObject = cbor(new Map<string, Cbor>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {clientDataJSON: b64u(clientData), attestationObject: b64u(attestationObject), transports: ["internal"]},
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }

  assert(challenge: string, opts: {origin?: string; counter?: number} = {}) {
    this.counter = opts.counter ?? this.counter + 1;
    const clientData = Buffer.from(JSON.stringify({type: "webauthn.get", challenge, origin: opts.origin ?? this.origin, crossOrigin: false}));
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const authData = Buffer.concat([this.#rpHash(), Buffer.from([0x05]), count]);
    const signature = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientData).digest()]), this.#key);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature)},
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }
}

/* --- a Solana wallet ------------------------------------------------------------------------------ */

export class TestWallet {
  readonly #private: KeyObject;
  readonly address: string;

  constructor() {
    const {privateKey, publicKey} = generateKeyPairSync("ed25519");
    this.#private = privateKey;
    const raw = Buffer.from(publicKey.export({format: "jwk"}).x!, "base64url");
    this.address = base58Encode(raw);
  }

  /** base64, as a wallet-standard `signMessage` result is usually sent. */
  sign(message: string): string {
    return sign(null, Buffer.from(message, "utf8"), this.#private).toString("base64");
  }
}

/* --- fixtures ------------------------------------------------------------------------------------- */

/** A spot in central Paris. */
export const PARIS = {lat: 48.8584, lng: 2.2945};

export function dropRow(over: Partial<DropRow> = {}): DropRow {
  return {
    id: "1001",
    groupId: "g1",
    place: 0,
    pubkey: "11111111111111111111111111111111",
    creator: "CreatorWa11et1111111111111111111111111111111",
    mint: "So11111111111111111111111111111111111111112",
    tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    tier: "team",
    type: "location_only",
    codeKind: null,
    title: "Test drop",
    lat: PARIS.lat,
    lng: PARIS.lng,
    radiusM: 100,
    country: "FR",
    amountPerClaim: "1000000",
    claimLimit: 100,
    opensAt: 1_700_000_000,
    expiresAt: 1_800_000_000,
    rotatingSecret: null,
    bufferPerClaim: "4000000",
    status: "active",
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    ...over,
  };
}

/** Three real-looking readings a few metres around a point, ending at `nowMs`. */
export function readingsAt(p: {lat: number; lng: number}, nowMs: number, over: Partial<Reading>[] = []): Reading[] {
  const jitter = [
    [0.00002, -0.00001, 12],
    [-0.00001, 0.00002, 9.5],
    [0.000015, 0.000005, 8],
  ] as const;
  return jitter.map(([dLat, dLng, acc], i) => ({lat: p.lat + dLat, lng: p.lng + dLng, accuracy: acc, at: nowMs - (2 - i) * 4_000, ...(over[i] ?? {})}));
}

export function ipFacts(over: Partial<IpFacts> = {}): IpFacts {
  return {source: "proxycheck", country: "FR", lat: 48.8566, lng: 2.3522, asn: "AS3215", type: "Wireless", flagged: null, ...over};
}

/** proxycheck.io v3's answer for a clean French mobile IP, shaped like the live service's. */
export function proxycheckBody(ip: string, over: {detections?: Record<string, unknown>; type?: string; country?: string; lat?: number; lng?: number; status?: string} = {}) {
  return {
    status: over.status ?? "ok",
    [ip]: {
      network: {asn: "AS3215", range: "92.184.0.0/16", provider: "Orange", organisation: "Orange Mobile", type: over.type ?? "Wireless"},
      location: {country_name: "France", country_code: over.country ?? "FR", city_name: "Paris", latitude: over.lat ?? 48.8566, longitude: over.lng ?? 2.3522},
      detections: {proxy: false, vpn: false, compromised: false, scraper: false, tor: false, hosting: false, anonymous: false, risk: 0, confidence: 100, ...over.detections},
    },
    query_time: 4,
  };
}

/** ipapi.is's answer (keyed API), shaped like its documentation. */
export function ipapiBody(over: Record<string, unknown> = {}) {
  return {
    ip: "92.184.1.2",
    is_bogon: false,
    is_mobile: true,
    is_crawler: false,
    is_datacenter: false,
    is_tor: false,
    is_proxy: false,
    is_vpn: false,
    is_abuser: false,
    company: {name: "Orange", type: "isp"},
    asn: {asn: 3215, type: "isp"},
    location: {country_code: "FR", latitude: 48.85, longitude: 2.35},
    ...over,
  };
}
