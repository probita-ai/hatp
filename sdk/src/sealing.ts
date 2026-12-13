// Sealed values (J§6.5, spec §8.6): a record chains and signs a salted digest of a personal value, and carries the
// value apart, so the value can be erased later while the chain and the signatures still verify.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashObject } from "./crypto.ts";

/** A value replaced by its digest. What the chain, the signature and any digest over the record cover. */
export interface Sealed {
  sealed: string;
}

/** The value behind a seal, with the salt that keeps the digest from being guessed from the value alone. */
export interface Disclosure {
  salt: string;
  value: unknown;
}

/** Disclosures by seal digest. Carried beside a record, outside its signature. */
export type Disclosures = Record<string, Disclosure>;

export function isSealed(v: unknown): v is Sealed {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && typeof (v as Sealed).sealed === "string";
}

/** `sealed` is `"sha256:" + base64url(SHA-256(JCS({ salt, value })))`, the salt 16 random bytes in base64url. */
export function sealDigest(d: Disclosure): string {
  return hashObject({ salt: d.salt, value: d.value });
}

/** Seals one value: the seal goes in the record, the disclosure to a vault. */
export function seal(value: unknown): { seal: Sealed; disclosure: Disclosure } {
  const disclosure = { salt: randomBytes(16).toString("base64url"), value };
  return { seal: { sealed: sealDigest(disclosure) }, disclosure };
}

/** Why a disclosure doesn't open a seal, or undefined. */
export function disclosureProblem(digest: string, d: Disclosure | undefined): string | undefined {
  if (!d || typeof d !== "object" || typeof d.salt !== "string" || !("value" in d)) return "no disclosure";
  return sealDigest(d) === digest ? undefined : "the disclosure doesn't match its seal";
}

/** The value behind `v` if it is a seal with a matching disclosure; `v` itself otherwise. */
export function opened<T>(v: T, disclosures: Disclosures | undefined): T {
  if (!isSealed(v)) return v;
  const d = disclosures?.[v.sealed];
  return d && !disclosureProblem(v.sealed, d) ? (d.value as T) : v;
}

/** Every seal digest in a value, at any depth. */
export function sealsIn(value: unknown, out: string[] = []): string[] {
  if (isSealed(value)) out.push(value.sealed);
  else if (Array.isArray(value)) value.forEach((x) => sealsIn(x, out));
  else if (value && typeof value === "object") Object.values(value).forEach((x) => sealsIn(x, out));
  return out;
}

/**
 * Where disclosures are kept, apart from the record and the Recorder's log. Erasing a value is deleting it here:
 * nothing else holds it.
 */
export interface Vault {
  put(digest: string, d: Disclosure): void;
  get(digest: string): Disclosure | undefined;
  delete(digest: string): void;
}

export class MemoryVault implements Vault {
  private m = new Map<string, Disclosure>();
  put(digest: string, d: Disclosure) {
    this.m.set(digest, structuredClone(d));
  }
  get(digest: string) {
    const d = this.m.get(digest);
    return d && structuredClone(d);
  }
  delete(digest: string) {
    this.m.delete(digest);
  }
  get size() {
    return this.m.size;
  }
}

/** One file per disclosure, written synchronously. Deleting unlinks the file. */
export class DirectoryVault implements Vault {
  dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }
  private file(digest: string) {
    if (!/^sha256:[A-Za-z0-9_-]{43}$/.test(digest)) throw new Error(`not a seal digest: ${digest}`);
    return join(this.dir, `${digest.slice(7)}.json`);
  }
  put(digest: string, d: Disclosure) {
    writeFileSync(this.file(digest), JSON.stringify(d));
  }
  get(digest: string) {
    const f = this.file(digest);
    return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Disclosure) : undefined;
  }
  delete(digest: string) {
    const f = this.file(digest);
    if (existsSync(f)) unlinkSync(f);
  }
}

/** A signed record without its disclosures: the form its signature covers. */
export function withoutDisclosures<T extends { disclosures?: Disclosures }>(record: T): Omit<T, "disclosures"> {
  const { disclosures: _d, ...rest } = record;
  return rest;
}
