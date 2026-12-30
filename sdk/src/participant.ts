// Helper for building resource participants (tool servers) — spec §5.2, §6.2, §7.
import { plannedAmount, withTolerance } from "./amounts.ts";
import type { FencingGuard } from "./locks.ts";
import { planDigest, signObject, verifyObject } from "./crypto.ts";
import type { Effect, PreviewCertainty } from "./journal.ts";
import { branchPreview, planPreviewProblem, signPlanPreview } from "./previews.ts";
import { disclosureProblem, isSealed, seal } from "./sealing.ts";
import type { Signer } from "./crypto.ts";
import { HatpError } from "./types.ts";
import type {
  Branch,
  CommitResult,
  CompensateRequest,
  Decision,
  Jwk,
  Money,
  Participant,
  Phase,
  PhaseRequest,
  Plan,
  PlanPreview,
  Precondition,
  PrepareRequest,
  Quote,
  Receipt,
  RenewRequest,
  RequestContext,
  Tier,
  Vote,
} from "./types.ts";

export interface OperationContext {
  txnId: string;
  branchId: string;
  plan: Plan;
  branch: Branch;
  /** Set by prepare for hold-tier operations; passed back to commit/abort. */
  holdRef?: string;
  /** What prepare observed (spec §7.1). A commit that can write conditionally (`ifVersion`) should use it. */
  preconditions?: Precondition[];
}

export type PrepareOutcome =
  | { ok: true; holdRef?: string; amount?: Money; preconditions?: Precondition[] }
  | { ok: false; code: string; message: string };

export interface OperationHandler {
  tier: Tier;
  /**
   * For writes a lock guards (spec §7.6): the resource this call writes. The call must then carry
   * `fencingToken` in its arguments, and the participant's `fencing` guard refuses a stale one.
   */
  fenced?(args: Record<string, unknown>): string | undefined;
  /**
   * hold: place the hold. compensate/final: validate only, no effect.
   * An operation that moves money MUST return `amount`, the most it will charge: only it knows the real
   * figure. A plan that understates it gets a `no` vote, and a hold just placed is released (spec §7.1).
   */
  prepare(args: Record<string, unknown>, ctx: OperationContext): Promise<PrepareOutcome>;
  /**
   * hold: convert hold into effect. compensate/final: perform the effect.
   * Throw only when the effect did not happen: the coordinator treats it as a definite failure.
   */
  commit(args: Record<string, unknown>, ctx: OperationContext): Promise<{
    compensationToken?: string;
    detail?: Record<string, unknown>;
    /** What the commit changed, in the preview's format, so the two can be compared (spec §5.6). Goes in the receipt. */
    effect?: Effect;
  }>;
  /**
   * compensate and final tiers: a dry run of this exact call, for the approver to see (spec §5.6). Changes nothing.
   * `exact` only if the commit can do nothing else. `preconditions` pin it to the versions it read, and need `observe`.
   */
  preview?(args: Record<string, unknown>, ctx: OperationContext): Promise<{ certainty: PreviewCertainty; effect?: Effect; preconditions?: Precondition[] }>;
  /** hold: release the hold. Others: usually nothing to do. */
  abort?(args: Record<string, unknown>, ctx: OperationContext): Promise<void>;
  /** compensate tier only. */
  compensate?(token: string, ctx: OperationContext): Promise<void>;
  /** hold tier, approval-first mode: non-binding price without placing a hold. */
  quote?(args: Record<string, unknown>, ctx: OperationContext): Promise<{ amount?: Money }>;
  /**
   * Current version and scope of each resource prepare returned in `preconditions`. Called just before
   * commit; any difference refuses the commit with PRECONDITION_CHANGED and changes nothing.
   * A commit can also throw `new HatpError("PRECONDITION_CHANGED", …)` itself, from a conditional write.
   */
  observe?(resources: string[], args: Record<string, unknown>, ctx: OperationContext): Promise<Precondition[]>;
}

/** Why a plan understates what this branch will cost, if it does. Tolerance is the plan's own allowance (spec §7.1). */
function understated(plan: Plan, branch: Branch, actual: Money): string | undefined {
  const planned = plannedAmount(plan, branch);
  if (!planned) return `plan states no amount, this operation costs ${actual.value} ${actual.currency}`;
  if (planned.currency !== actual.currency) return `plan states ${planned.currency}, this operation costs ${actual.currency}`;
  const limit = withTolerance(planned.value, plan.tolerance?.amountPercent);
  if (actual.value > limit) return `plan allows ${limit} ${planned.currency}, this operation costs ${actual.value}`;
  return undefined;
}

const sameConditions = (a: Precondition[] = [], b: Precondition[] = []) =>
  a.length === b.length && a.every((p, i) => p.resource === b[i].resource && p.version === b[i].version && p.scope === b[i].scope);

function changed(expected: Precondition[], current: Precondition[]): string | undefined {
  for (const p of expected) {
    const now = current.find((c) => c.resource === p.resource);
    if (!now) return `${p.resource} is gone`;
    if (now.version !== p.version) return `${p.resource} changed from version ${p.version} to ${now.version}`;
    if (now.scope !== p.scope) return `${p.resource}: scope changed from ${p.scope ?? "none"} to ${now.scope ?? "none"}`;
  }
  return undefined;
}

export interface ResourceParticipantOptions {
  id: string;
  signer: Signer;
  operations: Record<string, OperationHandler>;
  maxLeaseSeconds?: number;
  /** Longest a hold may last from prepare, renewals included; reported as holdHorizon. Unset: renewals are uncapped. */
  maxHoldSeconds?: number;
  /** Refuses writes with a stale fencing token, for operations that declare `fenced` (spec §7.6). */
  fencing?: FencingGuard;
  /** When set, commit/abort decisions must be signed by one of these coordinator keys. */
  coordinatorKeys?: Jwk[];
  now?: () => number;
}

interface BranchRecord {
  state: "PREPARED" | "VOTED_NO" | "COMMITTED" | "ABORTED" | "RELEASED" | "COMPENSATED";
  ctx: OperationContext;
  leaseExpiresAt?: number;
  holdHorizon?: number;
  results: Map<Phase, unknown>;
  /** A commit still running, so a retry that arrives meanwhile joins it instead of repeating the effect. */
  committing?: Promise<CommitResult>;
}

export function createResourceParticipant(opts: ResourceParticipantOptions): Participant & {
  /** Exposed for demos and tests: current state of every branch this participant knows. */
  inspect(): Record<string, string>;
} {
  const now = opts.now ?? Date.now;
  const maxLease = opts.maxLeaseSeconds ?? 1800;
  const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
  // A lease never runs past the hold's horizon.
  const leaseUntil = (rec: BranchRecord, seconds: number) => Math.min(now() + Math.min(seconds, maxLease) * 1000, rec.holdHorizon ?? Infinity);
  const branches = new Map<string, BranchRecord>();
  const key = (txnId: string, branchId: string) => `${txnId}/${branchId}`;

  const receipt = (phase: Phase, ctx: { txnId: string; branchId: string }, digest: string, outcome: string, detail?: Record<string, unknown>): Receipt =>
    signObject<Receipt>(
      { type: "hatp.receipt", txnId: ctx.txnId, branchId: ctx.branchId, planDigest: digest, phase, outcome, detail, issuedAt: new Date(now()).toISOString(), issuer: opts.id },
      opts.signer,
    );

  /** Why the preview a branch carries doesn't hold any more, or was never this participant's (spec §5.6). */
  function previewProblem(req: PrepareRequest, handler: OperationHandler, caller: string | undefined): string | undefined {
    const planned = req.plan.branches.find((b) => b.branchId === req.branchId)!;
    if (planned.preview === undefined) return undefined;
    const p = branchPreview(planned, req.disclosures);
    if (!p) return "the preview is sealed and its value was not disclosed";
    if (!handler.preview) return `${planned.operation.tool} offers no preview`;
    const problem = planPreviewProblem(p, req.plan, planned, { keys: opts.signer.publicJwk, now: now() });
    if (problem) return problem;
    return p.caller !== undefined && p.caller !== caller ? "the preview was made for another caller" : undefined;
  }

  function context(req: PrepareRequest): { branch: Branch; handler: OperationHandler } {
    if (planDigest(req.plan) !== req.planDigest) throw new HatpError("PLAN_MISMATCH", "plan digest does not match plan");
    const planned = req.plan.branches.find((b) => b.branchId === req.branchId);
    if (!planned || planned.participant !== opts.id) throw new HatpError("TXN_UNKNOWN", `branch ${req.branchId} is not addressed to ${opts.id}`);
    // Sealed arguments (spec §8.6): the digest covers the seal, and the request discloses the value to this branch.
    let branch = planned;
    const args = planned.operation.arguments;
    if (isSealed(args)) {
      const problem = disclosureProblem(args.sealed, req.disclosures?.[args.sealed]);
      if (problem) throw new HatpError("PLAN_MISMATCH", `branch ${req.branchId}'s arguments are sealed: ${problem}`);
      branch = { ...planned, operation: { ...planned.operation, arguments: req.disclosures![args.sealed].value as Record<string, unknown> } };
    }
    const handler = opts.operations[branch.operation.tool];
    if (!handler) throw new HatpError("NOT_SUPPORTED", `operation ${branch.operation.tool}`);
    if (handler.tier !== branch.tier) throw new HatpError("NOT_SUPPORTED", `${branch.operation.tool} is tier ${handler.tier}, plan says ${branch.tier}`);
    return { branch, handler };
  }

  /** Why a guarded write is refused (spec §7.6), or undefined. Records the token when it is current. */
  function fenceProblem(handler: OperationHandler, args: Record<string, unknown>): HatpError | undefined {
    const resource = handler.fenced?.(args);
    if (!resource) return undefined;
    if (!opts.fencing) return new HatpError("NOT_SUPPORTED", `${resource} is fenced but this participant keeps no fencing guard`);
    if (typeof args.fencingToken !== "number") return new HatpError("PLAN_INVALID", `a write to ${resource} must carry fencingToken`);
    try {
      opts.fencing.check(resource, args.fencingToken);
      return undefined;
    } catch (e) {
      return e as HatpError;
    }
  }

  function checkDecision(d: Decision, expected: "commit" | "abort", digest: string) {
    if (d.decision !== expected || d.planDigest !== digest) throw new HatpError("INVALID_STATE", "decision record does not match request");
    if (opts.coordinatorKeys && !opts.coordinatorKeys.some((k) => verifyObject(d, k))) {
      throw new HatpError("INVALID_STATE", "decision record signature not trusted");
    }
  }

  function lookup(txnId: string, branchId: string): BranchRecord {
    const rec = branches.get(key(txnId, branchId));
    if (!rec) throw new HatpError("TXN_UNKNOWN", `${txnId}/${branchId}`);
    return rec;
  }

  // Presumed abort: release holds whose lease ran out without a decision.
  async function expireIfNeeded(rec: BranchRecord) {
    if (rec.state === "PREPARED" && rec.leaseExpiresAt !== undefined && now() > rec.leaseExpiresAt) {
      const handler = opts.operations[rec.ctx.branch.operation.tool];
      await handler.abort?.(rec.ctx.branch.operation.arguments, rec.ctx);
      rec.state = "RELEASED";
    }
  }

  return {
    id: opts.id,

    inspect() {
      return Object.fromEntries([...branches].map(([k, v]) => [k, v.state]));
    },

    async quote(req: PrepareRequest): Promise<Quote> {
      const { branch, handler } = context(req);
      if (!handler.quote) throw new HatpError("NOT_SUPPORTED", "quote");
      const ctx: OperationContext = { txnId: req.txnId, branchId: req.branchId, plan: req.plan, branch };
      const q = await handler.quote(branch.operation.arguments, ctx);
      const validUntil = new Date(now() + 15 * 60_000).toISOString();
      const quoteRef = `Q-${req.txnId}-${req.branchId}`;
      return { amount: q.amount, quoteRef, validUntil, maxHoldSeconds: opts.maxHoldSeconds, receipt: receipt("quote", req, req.planDigest, "quoted", { amount: q.amount, quoteRef }) };
    },

    async preview(req: PrepareRequest, from: RequestContext = {}): Promise<PlanPreview> {
      const { branch, handler } = context(req);
      if (!handler.preview || handler.tier === "hold") throw new HatpError("NOT_SUPPORTED", `${branch.operation.tool} offers no preview`);
      const dry = await handler.preview(branch.operation.arguments, { txnId: req.txnId, branchId: req.branchId, plan: req.plan, branch });
      // Without `observe`, nothing could tell later that what the preview read has moved.
      if (dry.preconditions?.length && !handler.observe) throw new HatpError("NOT_SUPPORTED", `${branch.operation.tool}'s preview is pinned to versions it can't check again`);
      const planned = req.plan.branches.find((b) => b.branchId === req.branchId)!; // the digest covers the arguments as the plan carries them
      return signPlanPreview(opts.signer, { plan: req.plan, branch: planned, ...dry, caller: from.caller, now: now() });
    },

    async prepare(req: PrepareRequest, from: RequestContext = {}): Promise<Vote> {
      const existing = branches.get(key(req.txnId, req.branchId));
      if (existing) await expireIfNeeded(existing);
      // Idempotent, except that a released hold may be placed again (spec §6.2).
      if (existing?.results.has("prepare") && existing.state !== "RELEASED") return existing.results.get("prepare") as Vote;

      let branch: Branch;
      let handler: OperationHandler;
      try {
        ({ branch, handler } = context(req));
      } catch (e) {
        const code = e instanceof HatpError ? e.code : "NOT_SUPPORTED";
        return { vote: "no", reason: { code, message: (e as Error).message }, receipt: receipt("prepare", req, req.planDigest, "no", { code }) };
      }

      const ctx: OperationContext = { txnId: req.txnId, branchId: req.branchId, plan: req.plan, branch };
      const stale = fenceProblem(handler, branch.operation.arguments);
      const unusable = previewProblem(req, handler, from.caller);
      let outcome: PrepareOutcome = stale ? { ok: false, code: stale.code, message: stale.message }
        : unusable ? { ok: false, code: "PREVIEW_STALE", message: unusable }
        : await handler.prepare(branch.operation.arguments, ctx);
      // What the preview read must still hold now, and is checked again at commit with what this dry run read.
      const pinned = branchPreview(req.plan.branches.find((b) => b.branchId === req.branchId)!, req.disclosures)?.preconditions;
      if (outcome.ok && pinned) {
        const read = outcome.preconditions ?? [];
        const rest = pinned.filter((p) => !read.some((r) => r.resource === p.resource));
        const current = [...read, ...(rest.length ? await handler.observe!(rest.map((p) => p.resource), branch.operation.arguments, ctx) : [])];
        const moved = changed(pinned, current);
        if (moved) {
          await handler.abort?.(branch.operation.arguments, { ...ctx, holdRef: outcome.holdRef });
          outcome = { ok: false, code: "PREVIEW_STALE", message: `${moved} since the preview` };
        } else outcome = { ...outcome, preconditions: [...read, ...rest] };
      }
      const short = outcome.ok && outcome.amount ? understated(req.plan, branch, outcome.amount) : undefined;
      if (outcome.ok && short) {
        await handler.abort?.(branch.operation.arguments, { ...ctx, holdRef: outcome.holdRef });
        outcome = { ok: false, code: "AMOUNT_UNDERSTATED", message: short };
      }
      const rec: BranchRecord = { state: outcome.ok ? "PREPARED" : "VOTED_NO", ctx, results: new Map() };
      let vote: Vote;
      if (outcome.ok) {
        ctx.holdRef = outcome.holdRef;
        ctx.preconditions = outcome.preconditions?.length ? outcome.preconditions : undefined;
        if (handler.tier === "hold") {
          if (opts.maxHoldSeconds !== undefined) rec.holdHorizon = now() + opts.maxHoldSeconds * 1000;
          rec.leaseExpiresAt = leaseUntil(rec, req.leaseSeconds);
          // In holds-first the humans sign this hold's end; without a cap that end is the first lease,
          // so renewals stop there and a commit after it fails (spec §5.4).
          if (req.plan.prepareOrder === "holds-first") rec.holdHorizon ??= rec.leaseExpiresAt;
        }
        const holdHorizon = iso(rec.holdHorizon);
        vote = {
          vote: "yes",
          holdRef: outcome.holdRef,
          amount: outcome.amount,
          leaseExpiresAt: iso(rec.leaseExpiresAt),
          holdHorizon,
          preconditions: ctx.preconditions,
          receipt: receipt("prepare", req, req.planDigest, "yes", { holdRef: outcome.holdRef, amount: outcome.amount, holdHorizon, preconditions: ctx.preconditions }),
        };
      } else {
        vote = { vote: "no", reason: { code: outcome.code, message: outcome.message }, receipt: receipt("prepare", req, req.planDigest, "no", { code: outcome.code }) };
      }
      rec.results.set("prepare", vote);
      branches.set(key(req.txnId, req.branchId), rec);
      return vote;
    },

    async commit(req: PhaseRequest): Promise<CommitResult> {
      const rec = lookup(req.txnId, req.branchId);
      if (rec.results.has("commit")) return rec.results.get("commit") as CommitResult;
      if (rec.committing) return rec.committing;
      checkDecision(req.decisionRecord, "commit", req.planDigest);
      await expireIfNeeded(rec);
      if (rec.state === "RELEASED") throw new HatpError("HOLD_EXPIRED", `${req.branchId} lease expired before commit`);
      if (rec.state !== "PREPARED") throw new HatpError("INVALID_STATE", `cannot commit from ${rec.state}`);
      if (rec.committing) return rec.committing; // another commit started while this one checked expiry

      const handler = opts.operations[rec.ctx.branch.operation.tool];
      // The coordinator returns what this participant signed at prepare; anything else is not that commit.
      if (!sameConditions(rec.ctx.preconditions, req.preconditions)) throw new HatpError("INVALID_STATE", "commit carries other preconditions than prepare returned");
      rec.committing = (async () => {
        const args = rec.ctx.branch.operation.arguments;
        // A newer lock holder may have written since prepare: check the token again, before any effect.
        const stale = fenceProblem(handler, args);
        if (stale) throw new HatpError(stale.code, stale.message);
        const expected = rec.ctx.preconditions;
        if (expected && handler.observe) {
          const why = changed(expected, await handler.observe(expected.map((p) => p.resource), args, rec.ctx));
          if (why) throw new HatpError("PRECONDITION_CHANGED", why); // fail closed: nothing was done
        }
        let out;
        try {
          out = await handler.commit(args, rec.ctx);
        } catch (e) {
          if (e instanceof HatpError && e.code === "PRECONDITION_CHANGED") throw e;
          throw new HatpError("COMMIT_FAILED", (e as Error).message); // definite: the effect did not happen
        }
        rec.state = "COMMITTED";
        // Arguments that were sealed say this plan holds personal values: what the call changed is sealed too (spec §8.6).
        const sealed = out.effect && isSealed(rec.ctx.plan.branches.find((b) => b.branchId === req.branchId)?.operation.arguments) ? seal(out.effect) : undefined;
        const effect = sealed?.seal ?? out.effect;
        const result: CommitResult = {
          compensationToken: out.compensationToken,
          ...(sealed ? { disclosures: { [sealed.seal.sealed]: sealed.disclosure } } : {}),
          receipt: receipt("commit", req, req.planDigest, "committed", { ...out.detail, ...(effect ? { effect } : {}), compensationToken: out.compensationToken }),
        };
        rec.results.set("commit", result);
        return result;
      })();
      try {
        return await rec.committing;
      } finally {
        rec.committing = undefined;
      }
    },

    async abort(req: PhaseRequest): Promise<{ receipt: Receipt }> {
      const rec = branches.get(key(req.txnId, req.branchId));
      if (!rec) return { receipt: receipt("abort", req, req.planDigest, "unknown-branch") }; // never prepared: nothing to undo
      if (rec.results.has("abort")) return rec.results.get("abort") as { receipt: Receipt };
      checkDecision(req.decisionRecord, "abort", req.planDigest);
      if (rec.state === "COMMITTED") throw new HatpError("INVALID_STATE", "already committed; use compensate");
      if (rec.state === "PREPARED") {
        await opts.operations[rec.ctx.branch.operation.tool].abort?.(rec.ctx.branch.operation.arguments, rec.ctx);
      }
      rec.state = "ABORTED";
      const result = { receipt: receipt("abort", req, req.planDigest, "aborted") };
      rec.results.set("abort", result);
      return result;
    },

    async compensate(req: CompensateRequest): Promise<{ receipt: Receipt }> {
      const rec = lookup(req.txnId, req.branchId);
      if (rec.results.has("compensate")) return rec.results.get("compensate") as { receipt: Receipt };
      const handler = opts.operations[rec.ctx.branch.operation.tool];
      if (handler.tier !== "compensate" || !handler.compensate) throw new HatpError("NOT_SUPPORTED", "compensate");
      if (rec.state !== "COMMITTED") throw new HatpError("INVALID_STATE", `cannot compensate from ${rec.state}`);
      try {
        await handler.compensate(req.compensationToken, rec.ctx);
      } catch (e) {
        throw new HatpError("COMPENSATION_FAILED", (e as Error).message);
      }
      rec.state = "COMPENSATED";
      const result = { receipt: receipt("compensate", req, req.planDigest, "compensated") };
      rec.results.set("compensate", result);
      return result;
    },

    async renew(req: RenewRequest): Promise<{ leaseExpiresAt: string; receipt: Receipt }> {
      const rec = lookup(req.txnId, req.branchId);
      await expireIfNeeded(rec);
      if (rec.state === "RELEASED") throw new HatpError("HOLD_EXPIRED", `${req.branchId} lease already expired`);
      if (rec.state !== "PREPARED" || rec.leaseExpiresAt === undefined) throw new HatpError("INVALID_STATE", "nothing to renew");
      rec.leaseExpiresAt = leaseUntil(rec, req.leaseSeconds);
      const leaseExpiresAt = iso(rec.leaseExpiresAt)!;
      return { leaseExpiresAt, receipt: receipt("renew", req, req.planDigest, "renewed", { leaseExpiresAt }) };
    },
  };
}
