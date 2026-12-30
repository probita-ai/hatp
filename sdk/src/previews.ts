// Effect previews in transaction Plans (spec §5.6): a compensate or final participant's signed dry run of its own
// branch, written into the Plan before it is digested, so the approval covers what the human was shown.
import { hashObject, newTxnId, signObject, verifyObject } from "./crypto.ts";
import type { KeyRing, Signer } from "./crypto.ts";
import { previewDeviation } from "./journal.ts";
import type { Deviation, Effect, PreviewCertainty } from "./journal.ts";
import { isSealed, opened } from "./sealing.ts";
import type { Disclosures } from "./sealing.ts";
import type { Branch, Jwk, Plan, PlanPreview, Precondition, Receipt } from "./types.ts";

/**
 * What a preview is bound to: this branch of this transaction, doing exactly this. Arguments count as the Plan
 * carries them, so for sealed arguments (spec §8.6) it covers the seal.
 */
export function operationDigest(plan: Pick<Plan, "txnId">, branch: Branch): string {
  return hashObject({ txnId: plan.txnId, branchId: branch.branchId, participant: branch.participant, tier: branch.tier, operation: branch.operation });
}

/** For a participant: signs a preview of one branch. It stays usable until the Plan's deadline. */
export function signPlanPreview(signer: Signer, c: { plan: Plan; branch: Branch; certainty: PreviewCertainty; effect?: Effect; preconditions?: Precondition[]; caller?: string; now?: number }): PlanPreview {
  return signObject<PlanPreview>({
    type: "hatp.preview", previewId: `pvw_${newTxnId().slice(4)}`, txnId: c.plan.txnId, branchId: c.branch.branchId, operationDigest: operationDigest(c.plan, c.branch),
    certainty: c.certainty,
    ...(c.certainty !== "none" && c.effect ? { effect: c.effect } : {}),
    ...(c.preconditions?.length ? { preconditions: c.preconditions } : {}),
    ...(c.caller !== undefined ? { caller: c.caller } : {}),
    issuedAt: new Date(c.now ?? Date.now()).toISOString(), expiresAt: c.plan.deadline, issuer: signer.id,
  }, signer);
}

/**
 * Why a preview can't be shown or relied on for a branch, or undefined. `keys` checks the participant's signature;
 * without it only the binding is checked, and the caller must not present the preview as verified.
 */
export function planPreviewProblem(p: PlanPreview, plan: Plan, branch: Branch, o: { keys?: KeyRing | Jwk; now?: number } = {}): string | undefined {
  if (!p || p.type !== "hatp.preview") return "not a preview";
  if (branch.tier === "hold") return "a hold is quoted, not previewed";
  if (p.certainty !== "exact" && p.certainty !== "predicted" && p.certainty !== "none") return `certainty ${String(p.certainty)} is not exact, predicted or none`;
  if (p.certainty === "none" ? p.effect !== undefined : typeof p.effect?.summary !== "string") return "a preview has an effect with a summary exactly when its certainty isn't none";
  if (p.issuer !== branch.participant) return `issued by ${p.issuer}, not ${branch.participant}`;
  if (p.txnId !== plan.txnId || p.branchId !== branch.branchId || p.operationDigest !== operationDigest(plan, branch)) return "it is for another operation";
  if (o.keys) {
    const ok = "verify" in o.keys ? o.keys.verify(p) : verifyObject(p, o.keys);
    if (!p.signature?.kid.startsWith(`${p.issuer}#`) || !ok) return "the participant's signature does not verify";
  }
  if (o.now !== undefined && !(Date.parse(p.expiresAt) > o.now)) return "it has expired";
  return undefined;
}

/** The preview a branch carries, opened if it was sealed. Undefined when it has none, or its value isn't disclosed. */
export function branchPreview(branch: Branch, disclosures?: Disclosures): PlanPreview | undefined {
  const p = opened<unknown>(branch.preview, disclosures);
  return p && !isSealed(p) ? (p as PlanPreview) : undefined;
}

/**
 * Where a committed branch differs from the preview its approvers saw, computed from the Plan and the commit receipt
 * alone (J§7.1's comparison). `unknown`: a sealed value wasn't disclosed, so there is nothing to compare.
 */
export function branchDeviation(branch: Branch, commit: Receipt, disclosures?: Disclosures): Deviation | undefined | "unknown" {
  if (!branch.preview) return undefined;
  const preview = branchPreview(branch, disclosures);
  const effect = opened<unknown>(commit.detail?.effect, disclosures);
  if (!preview || isSealed(effect)) return "unknown";
  return previewDeviation(preview, effect as Effect | undefined);
}
