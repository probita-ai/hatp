// Canonical JSON (RFC 8785 subset), SHA-256 digests, and Ed25519 signatures (spec §8).
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { Jwk, Plan, Signature } from "./types.ts";

/** JCS-style canonical JSON: sorted keys, no whitespace, undefined dropped. */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v ?? null)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
}

export function sha256(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("base64url");
}

export function planDigest(plan: Plan): string {
  return `sha256:${sha256(canonicalize(plan))}`;
}

export function hashObject(value: unknown): string {
  return `sha256:${sha256(canonicalize(value))}`;
}

export interface Signer {
  /** Issuer identity written into signed objects (participant URI, human:// or agent:// address). */
  id: string;
  kid: string;
  publicJwk: Jwk;
  privateKey: KeyObject;
}

export function createSigner(id: string, kid = `${id}#key-1`): Signer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return { id, kid, privateKey, publicJwk: { kid, kty: "OKP", crv: "Ed25519", x: jwk.x } };
}

function payloadOf(obj: { signature?: Signature }): Buffer {
  const { signature: _ignored, ...rest } = obj;
  return Buffer.from(canonicalize(rest), "utf8");
}

/** Returns a copy of `obj` with a detached Ed25519 signature over its canonical form. */
export function signObject<T extends { signature?: Signature }>(obj: T, signer: Signer): T {
  const sig = sign(null, payloadOf(obj), signer.privateKey).toString("base64url");
  return { ...obj, signature: { alg: "Ed25519", kid: signer.kid, sig } };
}

/**
 * When a signed object says it was signed (spec §8.2): its `issuedAt`, `decidedAt` (approvals, decisions),
 * `recordedAt` or `at`, or, for a record, its last event. The signer states it, so it is what the signer claims.
 */
export function signedAt(obj: unknown): number | undefined {
  const o = obj as Record<string, unknown>;
  for (const k of ["issuedAt", "decidedAt", "recordedAt", "at"]) {
    const t = typeof o?.[k] === "string" ? Date.parse(o[k] as string) : NaN;
    if (Number.isFinite(t)) return t;
  }
  const events = o?.events;
  const last = Array.isArray(events) ? (events.at(-1) as { at?: unknown } | undefined) : undefined;
  const t = typeof last?.at === "string" ? Date.parse(last.at) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

export interface KeyUseOptions {
  /**
   * For an auditor who has other evidence of when things were signed: accept what a revoked key signed before
   * `revokedAt`. The object's own date is only the signer's claim, and whoever stole the key can backdate.
   */
  acceptBeforeRevocation?: boolean;
}

/** Why `jwk` can't vouch for `obj` given its lifecycle (spec §8.2), or undefined. Signatures aren't checked here. */
export function keyProblem(obj: unknown, jwk: Jwk, o: KeyUseOptions = {}): string | undefined {
  const at = signedAt(obj);
  if (jwk.revokedAt) {
    const revoked = Date.parse(jwk.revokedAt);
    if (!o.acceptBeforeRevocation) return `${jwk.kid} was revoked at ${jwk.revokedAt}`;
    if (at === undefined || !(at < revoked)) return `${jwk.kid} was revoked at ${jwk.revokedAt}, and this is not dated before that`;
  }
  if (jwk.retiredAt) {
    if (at === undefined) return `${jwk.kid} was retired at ${jwk.retiredAt}, and this carries no date to show it was signed before`;
    if (!(at < Date.parse(jwk.retiredAt))) return `${jwk.kid} was retired at ${jwk.retiredAt}, before this was signed`;
  }
  return undefined;
}

export function verifyObject(obj: { signature?: Signature }, jwk: Jwk, o: KeyUseOptions = {}): boolean {
  if (!obj.signature || obj.signature.kid !== jwk.kid) return false;
  if (keyProblem(obj, jwk, o)) return false;
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  return verify(null, payloadOf(obj), key, Buffer.from(obj.signature.sig, "base64url"));
}

/**
 * Maps key ids to public keys so anyone can verify receipts, approvals, cards, and records. Each key's lifecycle
 * is honoured (spec §8.2): a retired key verifies only what it signed before retiring, and a revoked one nothing.
 */
export class KeyRing {
  private keys = new Map<string, Jwk>();

  /**
   * Adds keys, or learns of a key's retirement or revocation. Both stick: adding the same key again without them,
   * from an older copy of a capability, say, doesn't bring it back. The earliest date wins.
   */
  add(...jwks: Jwk[]): this {
    for (const k of jwks) {
      const had = this.keys.get(k.kid);
      if (!had || had.x !== k.x) {
        this.keys.set(k.kid, k);
        continue;
      }
      const earliest = (a?: string, b?: string) => (!a ? b : !b ? a : Date.parse(a) <= Date.parse(b) ? a : b);
      const retiredAt = earliest(had.retiredAt, k.retiredAt);
      const revokedAt = earliest(had.revokedAt, k.revokedAt);
      this.keys.set(k.kid, { ...k, ...(retiredAt ? { retiredAt } : {}), ...(revokedAt ? { revokedAt } : {}) });
    }
    return this;
  }

  /** The key as this ring knows it, lifecycle included. */
  get(kid: string): Jwk | undefined {
    return this.keys.get(kid);
  }

  /** Every key, lifecycle included. */
  list(): Jwk[] {
    return [...this.keys.values()];
  }

  verify(obj: { signature?: Signature }, o: KeyUseOptions = {}): boolean {
    const jwk = obj.signature && this.keys.get(obj.signature.kid);
    return !!jwk && verifyObject(obj, jwk, o);
  }
}

/**
 * Rotates a signer's key (spec §8.2): a new key under the next `kid`, and the old public key marked retired as of
 * now. Keep advertising the retired key beside the new one, so what the old key signed still verifies.
 */
export function rotateSigner(old: Signer, o: { kid?: string; at?: number } = {}): { signer: Signer; retired: Jwk } {
  const n = Number(/#key-(\d+)$/.exec(old.kid)?.[1] ?? "1");
  const signer = createSigner(old.id, o.kid ?? `${old.id}#key-${n + 1}`);
  if (signer.kid === old.kid) throw new Error(`the new key needs a kid other than ${old.kid}`);
  return { signer, retired: { ...old.publicJwk, retiredAt: new Date(o.at ?? Date.now()).toISOString() } };
}

export function nonce(): string {
  return randomUUID();
}

/** Time-ordered transaction id (sortable prefix + random suffix). */
export function newTxnId(): string {
  return `txn_${Date.now().toString(36)}${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}
