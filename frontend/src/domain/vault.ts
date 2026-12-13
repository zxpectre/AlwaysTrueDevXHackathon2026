// The master secrets at rest: AES-GCM encrypted in IndexedDB, under a key
// from WebAuthn PRF (Face ID, fingerprint, security key) or, without PRF, a
// 6-digit passcode stretched with PBKDF2 (600,000 iterations). Five wrong
// passcodes lock the secret for five minutes.
import { LOCKOUT_ATTEMPTS, LOCKOUT_MS, PBKDF2_ITERATIONS } from "../config";
import { fromBase64Url, toBase64Url } from "./payload";

/** An encrypted secret and what is needed to derive its key again. */
export type SealedSecret =
  | { readonly kind: "passcode"; readonly salt: string; readonly iv: string; readonly ct: string }
  | { readonly kind: "prf"; readonly credentialId: string; readonly prfSalt: string; readonly iv: string; readonly ct: string };

/** Failed passcode attempts of one wallet. */
export type Lockout = { readonly failures: number; readonly lockedUntil: number };

const bytes = (b64: string): Uint8Array<ArrayBuffer> => {
  const out = fromBase64Url(b64);
  if (!out) throw new Error("corrupt vault entry");
  return new Uint8Array(out);
};
const random = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n));
const utf8 = (s: string) => new TextEncoder().encode(s);

/** AES-GCM key from a passcode and a salt (PBKDF2-SHA256). */
export async function keyFromPasscode(passcode: string, salt: Uint8Array<ArrayBuffer>, iterations = PBKDF2_ITERATIONS): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", utf8(passcode), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** AES-GCM key from a WebAuthn PRF output (HKDF-SHA256). */
export async function keyFromPrf(prfOutput: ArrayBuffer): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", prfOutput, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8("gccard-vault") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function encrypt(key: CryptoKey, plaintext: string): Promise<{ iv: string; ct: string }> {
  const iv = random(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, utf8(plaintext)));
  return { iv: toBase64Url(iv), ct: toBase64Url(ct) };
}

/** Decrypt with `key`; undefined when the key is wrong. */
async function decrypt(key: CryptoKey, iv: string, ct: string): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(iv) }, key, bytes(ct)));
  } catch {
    return undefined;
  }
}

/** Seal `secret` under a passcode. */
export async function sealWithPasscode(secret: string, passcode: string, iterations = PBKDF2_ITERATIONS): Promise<SealedSecret> {
  const salt = random(16);
  return { kind: "passcode", salt: toBase64Url(salt), ...(await encrypt(await keyFromPasscode(passcode, salt, iterations), secret)) };
}

/** Seal `secret` under a PRF output of `credentialId` evaluated at `prfSalt`. */
export async function sealWithPrf(secret: string, credentialId: string, prfSalt: string, prfOutput: ArrayBuffer): Promise<SealedSecret> {
  return { kind: "prf", credentialId, prfSalt, ...(await encrypt(await keyFromPrf(prfOutput), secret)) };
}

/** Open a passcode-sealed secret; undefined on a wrong passcode. */
export async function openWithPasscode(sealed: SealedSecret, passcode: string, iterations = PBKDF2_ITERATIONS): Promise<string | undefined> {
  if (sealed.kind !== "passcode") throw new Error("not a passcode vault");
  return decrypt(await keyFromPasscode(passcode, bytes(sealed.salt), iterations), sealed.iv, sealed.ct);
}

/** Open a PRF-sealed secret with the PRF output of its credential. */
export async function openWithPrf(sealed: SealedSecret, prfOutput: ArrayBuffer): Promise<string | undefined> {
  if (sealed.kind !== "prf") throw new Error("not a biometric vault");
  return decrypt(await keyFromPrf(prfOutput), sealed.iv, sealed.ct);
}

// ── Lockout ──────────────────────────────────────────────────────────────────

export const NO_LOCKOUT: Lockout = { failures: 0, lockedUntil: 0 };

/** True while the secret is locked after too many wrong passcodes. */
export const isLocked = (l: Lockout, now: number): boolean => now < l.lockedUntil;

/** The lockout after one more wrong passcode: every 5th failure locks for 5 minutes. */
export function afterFailure(l: Lockout, now: number): Lockout {
  const failures = l.failures + 1;
  return failures >= LOCKOUT_ATTEMPTS ? { failures: 0, lockedUntil: now + LOCKOUT_MS } : { failures, lockedUntil: l.lockedUntil };
}

// ── WebAuthn PRF ─────────────────────────────────────────────────────────────

type PrfResults = { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };

/** True when the browser can create platform credentials at all (PRF support is known only after creation). */
export const hasWebAuthn = (): boolean => typeof window !== "undefined" && "PublicKeyCredential" in window && !!navigator.credentials;

/**
 * Create a credential with the PRF extension and evaluate it once.
 * Undefined when the authenticator does not support PRF (then a passcode is used).
 */
export async function createPrfCredential(label: string): Promise<{ credentialId: string; prfSalt: string; output: ArrayBuffer } | undefined> {
  if (!hasWebAuthn()) return undefined;
  const prfSalt = random(32);
  try {
    const cred = (await navigator.credentials.create({
      publicKey: {
        rp: { name: "GC Card" },
        user: { id: random(16), name: label, displayName: label },
        challenge: random(32),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
        extensions: { prf: { eval: { first: prfSalt } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;
    if (!cred) return undefined;
    const credentialId = toBase64Url(new Uint8Array(cred.rawId));
    const created = cred.getClientExtensionResults() as PrfResults;
    if (!created.prf?.enabled) return undefined;
    const output = created.prf.results?.first ?? (await evaluatePrf(credentialId, toBase64Url(prfSalt)));
    return output ? { credentialId, prfSalt: toBase64Url(prfSalt), output } : undefined;
  } catch {
    return undefined;
  }
}

/** Evaluate the PRF of a credential (asks for Face ID / fingerprint). */
export async function evaluatePrf(credentialId: string, prfSalt: string): Promise<ArrayBuffer | undefined> {
  try {
    const assertion = (await navigator.credentials.get({
      publicKey: {
        challenge: random(32),
        allowCredentials: [{ type: "public-key", id: bytes(credentialId) }],
        userVerification: "required",
        extensions: { prf: { eval: { first: bytes(prfSalt) } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;
    return (assertion?.getClientExtensionResults() as PrfResults | undefined)?.prf?.results?.first;
  } catch {
    return undefined;
  }
}
