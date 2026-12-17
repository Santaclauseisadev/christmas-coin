/**
 * One stable identity per phone without fingerprinting: an optional passkey. The phone creates it
 * once (Face ID / fingerprint) and its private key never leaves the device. A claim may carry an
 * assertion over a fresh server challenge; the device id used for the per-phone limits is then the
 * passkey's credential id, which only that authenticator can sign for. Without one (wallet apps'
 * own browsers often can't make passkeys) the wallet stands in for the phone.
 *
 * Challenges are single-use nonces in the drops store (`passkey:register`, `passkey:assert`).
 */
import {randomBytes} from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type {DropsStore} from "./store";

export const CHALLENGE_TTL_SECS = 5 * 60;

export interface RelyingParty {
  /** The site's host name, e.g. christmascoin.example. */
  readonly rpID: string;
  /** The page origin the browser reports, e.g. https://christmascoin.example. */
  readonly origin: string;
}

export function relyingParty(siteOrigin: string): RelyingParty {
  const u = new URL(siteOrigin);
  return {rpID: u.hostname, origin: u.origin};
}

export async function registrationOptions(store: DropsStore, rp: RelyingParty, now: number) {
  const options = await generateRegistrationOptions({
    rpName: "Christmas Coin drops",
    rpID: rp.rpID,
    // Not an account: a random handle, so the passkey names no person.
    userName: `xmas-drops-${randomBytes(4).toString("hex")}`,
    userDisplayName: "Christmas Coin drops on this phone",
    userID: new Uint8Array(randomBytes(16)),
    attestationType: "none",
    authenticatorSelection: {residentKey: "preferred", userVerification: "required", authenticatorAttachment: "platform"},
    timeout: CHALLENGE_TTL_SECS * 1000,
  });
  await store.issueNonce(options.challenge, "passkey:register", "", now + CHALLENGE_TTL_SECS);
  return options;
}

export type DeviceOutcome = {ok: true; deviceId: string} | {ok: false; reason: string};

export async function registerDevice(store: DropsStore, rp: RelyingParty, response: unknown, now: number): Promise<DeviceOutcome> {
  try {
    const v = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge: (c) => store.consumeNonce(c, "passkey:register", "", now),
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
    });
    if (!v.verified) return {ok: false, reason: "This phone's passkey couldn't be set up. Try again."};
    const c = v.registrationInfo.credential;
    await store.addDevice({
      id: c.id,
      publicKey: Buffer.from(c.publicKey).toString("base64url"),
      counter: c.counter,
      transports: c.transports ?? [],
      createdAt: now,
      lastUsedAt: null,
    });
    return {ok: true, deviceId: c.id};
  } catch {
    return {ok: false, reason: "This phone's passkey couldn't be set up. Try again."};
  }
}

export async function assertionOptions(store: DropsStore, rp: RelyingParty, deviceId: string | null, now: number) {
  const options = await generateAuthenticationOptions({
    rpID: rp.rpID,
    userVerification: "required",
    ...(deviceId ? {allowCredentials: [{id: deviceId}]} : {}),
    timeout: CHALLENGE_TTL_SECS * 1000,
  });
  await store.issueNonce(options.challenge, "passkey:assert", "", now + CHALLENGE_TTL_SECS);
  return options;
}

/** Checks a claim's passkey assertion; spends its challenge. The device id is the credential id. */
export async function verifyDevice(store: DropsStore, rp: RelyingParty, response: unknown, now: number): Promise<DeviceOutcome> {
  const r = response as AuthenticationResponseJSON | null;
  if (r === null || typeof r !== "object" || typeof r.id !== "string") return {ok: false, reason: "Confirm with this phone's passkey first."};
  const device = await store.getDevice(r.id);
  if (device === null) return {ok: false, reason: "This phone's passkey isn't set up here yet. Set it up and try again."};
  try {
    const v = await verifyAuthenticationResponse({
      response: r,
      expectedChallenge: (c) => store.consumeNonce(c, "passkey:assert", "", now),
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      credential: {id: device.id, publicKey: new Uint8Array(Buffer.from(device.publicKey, "base64url")), counter: device.counter, transports: [...device.transports]},
      requireUserVerification: true,
    });
    if (!v.verified) return {ok: false, reason: "This phone's passkey didn't check out. Try again."};
    await store.touchDevice(device.id, v.authenticationInfo.newCounter, now);
    return {ok: true, deviceId: device.id};
  } catch {
    return {ok: false, reason: "This phone's passkey didn't check out. Try again."};
  }
}
