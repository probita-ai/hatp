// Trust across organisations (spec §4.6): signed agent identities. A request carries a proof signed by the calling
// agent; the agent's own organisation vouches for its key in the discovery document its domain serves (§4.5), and the
// receiving organisation lists which organisations it deals with, and for how much.
import { amountProblem, withTolerance } from "./amounts.ts";
import { hashObject, nonce, signObject, verifyObject } from "./crypto.ts";
import type { Signer } from "./crypto.ts";
import { fetchDiscovery } from "./discovery.ts";
import type { OrgDiscovery } from "./discovery.ts";
import { planTotals } from "./human-gateway.ts";
import { HatpError } from "./types.ts";
import type { Decision, Money, Plan, Signature } from "./types.ts";

/** A calling agent's signature over one request (spec §4.6). Travels beside the request, never inside its parameters. */
export interface CallerProof {
  type: "hatp.request";
  method: string;
  /** Who the request is for: a participant URI or agent id. A proof for one server is useless at another. */
  audience: string;
  /** SHA-256 over JCS(params). */
  paramsDigest: string;
  /** The calling agent, `agent://{org}/{name}`. */
  caller: string;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
  signature?: Signature;
}

const PROOF_SECONDS = 120;
const MAX_PROOF_SECONDS = 300;

/** The organisation in an `agent://` or `human://` address, lower case, or undefined. */
export function orgOf(address: unknown): string | undefined {
  return typeof address === "string" ? /^(?:agent|human):\/\/([^/?#]+)\/[^?#]/.exec(address)?.[1].toLowerCase() : undefined;
}

/**
 * Whether `caller` may submit this plan (spec §7.8): it must be the plan's initiator, and its organisation speaks for
 * its own people only.
 */
export function checkInitiator(plan: Plan, caller: string): void {
  if (plan.initiator !== caller) throw new HatpError("CALLER_UNTRUSTED", `the plan's initiator is ${plan.initiator}, the caller is ${caller}`);
  if (plan.onBehalfOf !== undefined && orgOf(plan.onBehalfOf) !== orgOf(caller)) throw new HatpError("CALLER_UNTRUSTED", `${caller} can't act on behalf of ${plan.onBehalfOf}`);
}

/** Signs one request as `signer.id`. Every attempt needs a new proof: a receiver accepts each only once. */
export function signRequest(signer: Signer, r: { method: string; params: unknown; audience: string; now?: number; ttlSeconds?: number }): CallerProof {
  const t = r.now ?? Date.now();
  return signObject<CallerProof>({
    type: "hatp.request", method: r.method, audience: r.audience, paramsDigest: hashObject(r.params), caller: signer.id,
    issuedAt: new Date(t).toISOString(), expiresAt: new Date(t + (r.ttlSeconds ?? PROOF_SECONDS) * 1000).toISOString(), nonce: nonce(),
  }, signer);
}

/** What this organisation lets another one's agents do here. */
export interface PartnerPolicy {
  /** Agent ids accepted. Default: every agent the partner's discovery document lists with the role a request needs. */
  agents?: string[];
  /** Actions its coordinators may ask this organisation's humans to approve (`requirement.action`). Default: any. */
  actions?: string[];
  /** The most one of its plans may spend, tolerance included, one per currency. A currency not listed is refused. Default: no limit. */
  maxAmounts?: Money[];
}

/** Which organisation drives each transaction. Keep it durable where the participant's own state is. */
export interface TxnBindings {
  get(txnId: string): { org: string; until: number } | undefined;
  set(txnId: string, b: { org: string; until: number }): void;
  delete(txnId: string): void;
  keys(): Iterable<string>;
}

export interface TrustGuardOptions {
  /** This server's own id: the audience proofs must name. */
  self: string;
  /** Organisations whose agents may call, by domain. Anyone else is refused, and never looked up. List your own to let your own agents in. */
  partners: Record<string, PartnerPolicy>;
  /** How to get an organisation's discovery document. Default `fetchDiscovery`. Return a pinned document to not depend on the domain. */
  discover?(org: string): Promise<OrgDiscovery>;
  /** How long a fetched document is used before it is fetched again; also how late a revoked key is noticed. Default 300. */
  cacheSeconds?: number;
  /** Clock difference allowed between organisations. Default 60. */
  maxSkewSeconds?: number;
  bindings?: TxnBindings;
  now?: () => number;
}

export interface AdmittedCaller {
  /** The verified agent id. */
  caller: string;
  org: string;
}

export interface TrustGuard {
  self: string;
  /** Verifies who sent a request and that they may send it. Throws CALLER_UNTRUSTED, or AUTHORITY_INSUFFICIENT past a partner's limits. */
  admit(method: string, params: Record<string, unknown>, proof: unknown): Promise<AdmittedCaller>;
}

const BIND_AFTER_DEADLINE_MS = 7 * 86_400_000; // late outcomes and compensations still come after the deadline

/**
 * Decides which remote agents a server listens to (spec §4.6). `serveHatp` in hatp-mcp and `createA2AService` take
 * one as `trust`, and run it before anything else sees the request.
 */
export function createTrustGuard(opts: TrustGuardOptions): TrustGuard {
  const now = opts.now ?? Date.now;
  const discover = opts.discover ?? ((org: string) => fetchDiscovery(org));
  const cacheMs = (opts.cacheSeconds ?? 300) * 1000;
  const skewMs = (opts.maxSkewSeconds ?? 60) * 1000;
  const partners = new Map(Object.entries(opts.partners).map(([org, p]) => [org.toLowerCase(), p]));
  const docs = new Map<string, { at: number; doc: Promise<OrgDiscovery> }>();
  const seen = new Map<string, number>(); // proofs already used, until they expire
  const bindings: TxnBindings = opts.bindings ?? new Map<string, { org: string; until: number }>();
  const refuse = (m: string) => new HatpError("CALLER_UNTRUSTED", m);

  const load = (org: string, fresh = false): Promise<OrgDiscovery> => {
    const had = docs.get(org);
    if (had && now() - had.at < (fresh ? Math.min(10_000, cacheMs) : cacheMs)) return had.doc; // at most one refetch per 10 s, so bad kids can't cause a flood
    const doc = discover(org);
    const entry = { at: now(), doc };
    docs.set(org, entry);
    doc.catch(() => { if (docs.get(org) === entry) docs.delete(org); }); // a failure isn't remembered
    return doc;
  };

  type Role = "coordinator" | "initiator";
  /** Checks that `obj` was signed by `agent`, with a key its own organisation lists for it. */
  async function verifyAgent(agent: string, obj: { signature?: Signature }, role: Role | undefined): Promise<string> {
    const org = orgOf(agent);
    if (!org || !agent.startsWith("agent://")) throw refuse(`${String(agent)} is not an agent address`);
    const policy = partners.get(org);
    if (!policy) throw refuse(`${org} is not an organisation this server deals with`);
    if (policy.agents && !policy.agents.includes(agent)) throw refuse(`${agent} is not one of ${org}'s agents this server deals with`);
    const kid = obj.signature?.kid;
    if (typeof kid !== "string" || !kid.startsWith(`${agent}#`)) throw refuse(`not signed with a key of ${agent}`);
    for (const fresh of [false, true]) {
      let doc: OrgDiscovery;
      try {
        doc = await load(org, fresh);
      } catch (e) {
        throw refuse(`could not get ${org}'s discovery document: ${(e as Error).message}`); // fail closed
      }
      const listed = doc.agents?.find((a) => a.id === agent);
      const key = listed?.keys.find((k) => k.kid === kid);
      if (!listed || !key) {
        if (!fresh) continue; // it may have been added since
        throw refuse(`${org} does not vouch for ${listed ? `key ${kid}` : agent}`);
      }
      if (role && !listed.roles?.includes(role)) throw refuse(`${org} does not list ${agent} as ${role === "initiator" ? "an" : "a"} ${role}`);
      if (!verifyObject(obj, key)) throw refuse(`${agent}'s signature does not verify`);
      return org;
    }
    throw refuse(`${org} does not vouch for ${agent}`);
  }

  /** The partner's limits on a plan: its totals with tolerance, and what its approval groups ask for (all of them, for a whole plan submitted here). */
  function checkLimits(org: string, plan: Plan, branchId: unknown) {
    const policy = partners.get(org)!;
    for (const g of plan.approvals ?? []) {
      if (branchId !== undefined && `approval:${g?.groupId}` !== branchId) continue;
      if (policy.actions && !policy.actions.includes(g?.requirement?.action)) throw new HatpError("AUTHORITY_INSUFFICIENT", `${org} may not ask for ${g?.requirement?.action} here`);
    }
    if (!policy.maxAmounts) return;
    for (const t of planTotals(plan)) {
      const most = withTolerance(t.value, plan.tolerance?.amountPercent);
      const limit = policy.maxAmounts.find((m) => m.currency === t.currency)?.value ?? 0;
      if (most > limit) throw new HatpError("AUTHORITY_INSUFFICIENT", `${org} may spend at most ${limit} ${t.currency} in one plan here, this one allows ${most}`);
    }
  }

  return {
    self: opts.self,
    async admit(method, params, proof) {
      const p = proof as CallerProof | undefined;
      if (!p || typeof p !== "object" || p.type !== "hatp.request") throw refuse("the request carries no caller proof");
      if (p.method !== method || p.audience !== opts.self || p.paramsDigest !== hashObject(params)) throw refuse("the caller proof is for another request");
      const issued = Date.parse(p.issuedAt), expires = Date.parse(p.expiresAt);
      if (!(issued <= now() + skewMs) || !(expires > now() - skewMs) || !(expires - issued <= MAX_PROOF_SECONDS * 1000)) throw refuse("the caller proof has expired, or is dated wrongly");
      if (typeof p.nonce !== "string" || !p.nonce) throw refuse("the caller proof has no nonce");

      const txn = method.startsWith("hatp/txn/");
      // begin, and status without a branch, go to a coordinator; every other hatp/txn/* comes from one.
      const toCoordinator = method === "hatp/txn/begin" || (method === "hatp/txn/status" && params.branchId === undefined);
      const submits = toCoordinator || method === "hatp/call/upgrade";
      const org = await verifyAgent(p.caller, p, submits ? "initiator" : txn ? "coordinator" : undefined);
      for (const [k, until] of seen) if (until < now()) seen.delete(k);
      const once = `${p.caller} ${p.nonce}`;
      if (seen.has(once)) throw refuse("the caller proof was already used");
      seen.set(once, expires + skewMs);
      const who = { caller: p.caller, org };
      if (!txn && !submits) return who;

      const plan = params.plan as Plan | undefined;
      if (plan !== undefined) {
        if (!plan || typeof plan !== "object" || !Array.isArray(plan.branches) || (plan.approvals !== undefined && !Array.isArray(plan.approvals))) throw new HatpError("PLAN_INVALID", "plan needs branches");
        if (params.txnId !== undefined && plan.txnId !== params.txnId) throw new HatpError("PLAN_MISMATCH", "txnId is not the plan's");
        const bad = amountProblem(plan);
        if (bad) throw new HatpError("PLAN_INVALID", bad);
        checkLimits(org, plan, params.branchId);
      }
      if (submits) return who; // the coordinator service keeps track of whose transaction it is

      // One organisation drives a transaction from its first request to its last. Any of its coordinators may take
      // over (§6.1); nobody else can commit, abort, poll or compensate it, even knowing its txnId and digest.
      const txnId = params.txnId;
      if (typeof txnId !== "string") throw new HatpError("PLAN_INVALID", "txnId required");
      for (const k of bindings.keys()) if (bindings.get(k)!.until < now()) bindings.delete(k);
      const bound = bindings.get(txnId);
      if (bound && bound.org !== org) throw refuse(`${txnId} is not ${org}'s transaction`);
      if (!bound) {
        if (!plan) throw method === "hatp/txn/abort" ? new HatpError("TXN_UNKNOWN", txnId) : refuse(`no transaction ${txnId} was prepared here by ${org}`);
        const deadline = Date.parse(plan.deadline);
        if (!Number.isFinite(deadline)) throw new HatpError("PLAN_INVALID", "deadline must be a timestamp");
        bindings.set(txnId, { org, until: deadline + BIND_AFTER_DEADLINE_MS });
      }
      if (method === "hatp/txn/commit" || method === "hatp/txn/abort") {
        const d = params.decisionRecord as Decision | undefined;
        if (d?.type !== "hatp.decision" || d.txnId !== txnId || d.planDigest !== params.planDigest) throw new HatpError("INVALID_STATE", "decision record does not match request");
        // It may be a decision the coordinator that crashed had logged, so its issuer needn't be this caller.
        if ((await verifyAgent(d.issuer, d, "coordinator")) !== org) throw refuse(`the decision is ${orgOf(d.issuer)}'s, not ${org}'s`);
      }
      return who;
    },
  };
}
