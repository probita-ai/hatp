// A coordinator other agents submit plans to (spec §7.8): hatp/txn/begin and hatp/txn/status, for whichever binding
// carries them. The initiator gets an answer at once and follows the transaction to its signed record.
import { validatePlan } from "./coordinator.ts";
import { planDigest } from "./crypto.ts";
import { checkInitiator } from "./trust.ts";
import { HatpError } from "./types.ts";
import type { Plan, RequestContext, TransactionRecord, TxnState } from "./types.ts";

/** Where a submitted transaction stands. `record` once it has ended; `error` if the coordinator couldn't run it. */
export interface TxnProgress {
  txnId: string;
  /** Digest of the plan as submitted. The one participants vote on is in the record: the coordinator completes the plan first (§5.4, §5.6). */
  planDigest: string;
  state: TxnState;
  record?: TransactionRecord;
  error?: { code?: string; message: string };
}

export interface CoordinatorService {
  begin(req: { plan: Plan }, ctx?: RequestContext): Promise<TxnProgress>;
  status(req: { txnId: string }, ctx?: RequestContext): Promise<TxnProgress>;
}

export interface CoordinatorServiceOptions {
  /** `createCoordinator()` fits. */
  coordinator: { run(plan: Plan): Promise<TransactionRecord> };
  /** How long an ended transaction can still be asked about. Default 86 400. */
  retainSeconds?: number;
  /** Most transactions one initiator may have running. Default 100. */
  maxRunning?: number;
  now?: () => number;
}

/**
 * Serves a coordinator to remote initiators. `ctx.caller` is who the binding verified: a plan must name that agent
 * as its `initiator`, may act only for a human of the same organisation, and only that agent can follow it.
 */
export function createCoordinatorService(opts: CoordinatorServiceOptions): CoordinatorService {
  const now = opts.now ?? Date.now;
  const retainMs = (opts.retainSeconds ?? 86_400) * 1000;
  const txns = new Map<string, { owner?: string; progress: TxnProgress; endedAt?: number }>();
  const prune = () => {
    for (const [k, t] of txns) if (t.endedAt !== undefined && t.endedAt + retainMs < now()) txns.delete(k);
  };

  return {
    async begin(req, ctx = {}) {
      prune();
      const plan = req?.plan;
      if (!plan || typeof plan !== "object" || typeof plan.txnId !== "string" || !Array.isArray(plan.branches)) throw new HatpError("PLAN_INVALID", "plan with a txnId and branches required");
      if (ctx.caller !== undefined) checkInitiator(plan, ctx.caller);
      const digest = planDigest(plan);
      const had = txns.get(plan.txnId);
      if (had) {
        if (had.owner !== ctx.caller || had.progress.planDigest !== digest) throw new HatpError("INVALID_STATE", `${plan.txnId} is already in use`);
        return had.progress; // the same begin again, after a lost answer
      }
      validatePlan(plan, now());
      if ([...txns.values()].filter((t) => t.owner === ctx.caller && t.endedAt === undefined).length >= (opts.maxRunning ?? 100)) throw new HatpError("INVALID_STATE", "too many transactions running for this initiator");
      const entry: { owner?: string; progress: TxnProgress; endedAt?: number } = { owner: ctx.caller, progress: { txnId: plan.txnId, planDigest: digest, state: "PREPARING" } };
      txns.set(plan.txnId, entry);
      opts.coordinator.run(structuredClone(plan)).then(
        (record) => { entry.progress = { ...entry.progress, state: record.state, record }; },
        // run() throwing says nothing about effects: it may have failed after the decision. Recovery (§6.1) finishes it.
        (e) => { entry.progress = { ...entry.progress, state: "NEEDS_ATTENTION", error: { ...(e instanceof HatpError ? { code: e.code } : {}), message: (e as Error)?.message ?? String(e) } }; },
      ).finally(() => { entry.endedAt = now(); });
      return entry.progress;
    },

    async status(req, ctx = {}) {
      prune();
      const t = txns.get(req?.txnId);
      if (!t || t.owner !== ctx.caller) throw new HatpError("TXN_UNKNOWN", String(req?.txnId)); // the same answer for another's as for none
      return t.progress;
    },
  };
}
