// Core HATP v0.1 types. Mirrors spec/schemas/hatp.schema.json.
import type { Effect, PreviewCertainty } from "./journal.ts";
import type { Disclosures, Sealed } from "./sealing.ts";

export type Tier = "hold" | "compensate" | "final";

export interface Money {
  value: number;
  currency: string;
}

export interface Jwk {
  kid: string;
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  /**
   * Rotated out at this time (spec §8.2): it signs nothing new, and verifies only what was signed before it. The
   * owner keeps advertising it, so older records still verify.
   */
  retiredAt?: string;
  /** Reported compromised at this time (spec §8.2): it is no longer trusted for anything, whatever it signed. */
  revokedAt?: string;
}

/**
 * A passkey on a Human Card (spec §8.4). WebAuthn credentials are usually P-256 (ES256); Ed25519 (EdDSA) also works.
 * `rpId` is the WebAuthn relying party the credential is scoped to, so a verifier can check assertions offline.
 */
export type WebAuthnKey = { kid: string; use: "webauthn"; credentialId: string; rpId: string } & (
  | { kty: "EC"; crv: "P-256"; alg: "ES256"; x: string; y: string }
  | { kty: "OKP"; crv: "Ed25519"; alg: "EdDSA"; x: string }
);

/** A WebAuthn assertion over an approval challenge. All binary fields are base64url. */
export interface WebAuthnAssertion {
  /** The card key (`WebAuthnKey.kid`) that made it. */
  kid: string;
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export type Assurance = "human-signed" | "gateway-attested";

export interface Signature {
  alg: "Ed25519";
  kid: string;
  sig: string;
}

export interface Authority {
  action: string;
  maxAmount?: Money;
}

export interface Requirement {
  action: string;
  amount?: Money;
}

export type Channel = "slack" | "teams" | "sms" | "email" | "voice" | "web" | "push";

export interface HumanCard {
  id: string;
  displayName: string;
  org: string;
  roles: string[];
  pools?: string[];
  skills?: string[];
  authority: Authority[];
  channels: Channel[];
  availability?: { timezone?: string; status?: "available" | "busy" | "away" | "offline"; hours?: string };
  sla?: { ackSeconds?: number; decideSeconds?: number };
  capacity?: { maxOpen?: number; open?: number };
  delegates?: string[];
  /** Ed25519 signing keys, and passkeys the human can approve with (`use: "webauthn"`). */
  keys: (Jwk | WebAuthnKey)[];
  issuer: string;
  signature?: Signature;
}

export interface Branch {
  branchId: string;
  participant: string;
  tier: Tier;
  /** `arguments` may be sealed (spec §8.6): `{ "sealed": digest }`, its value disclosed to this participant only. */
  operation: { tool: string; arguments: Record<string, unknown> };
  amount?: Money;
  /** Branches this one pays for. Its planned amount is their sum, and it states no `amount` of its own (spec §5.1). */
  settles?: string[];
  /**
   * The participant's signed dry run of this branch (spec §5.6), written by the coordinator before the plan is
   * digested, so every approval covers it. Compensate and final branches only. Sealed when the arguments are.
   */
  preview?: PlanPreview | Sealed;
}

/**
 * A compensate or final participant's signed dry run of one branch (spec §5.6): what committing it would change,
 * found out without changing anything. The transaction form of the Journal's preview (J§7.1).
 */
export interface PlanPreview {
  type: "hatp.preview";
  previewId: string;
  txnId: string;
  branchId: string;
  /** `operationDigest`: this branch, participant, tier, tool and arguments. */
  operationDigest: string;
  /** `exact`: the commit will do this. `predicted`: it should; the result may differ. `none`: nothing to show. */
  certainty: PreviewCertainty;
  effect?: Effect;
  /** What the dry run read. The participant votes no with PREVIEW_STALE if any of it moved, and checks it again at commit. */
  preconditions?: Precondition[];
  /** Who asked, when the transport authenticated them. A prepare from anyone else is refused. */
  caller?: string;
  issuedAt: string;
  expiresAt: string;
  issuer: string;
  signature?: Signature;
}

export interface ApprovalGroup {
  groupId: string;
  address: string;
  quorum: { required: number };
  rejectPolicy?: "any" | "majority";
  requirement: Requirement;
  decideBy: string;
  /** Minimum assurance for an approval to count. `human-signed` asks only humans with a passkey on their card (spec §8.4). */
  assurance?: Assurance;
}

export type PrepareOrder = "parallel" | "approval-first" | "holds-first";

/** A hold as placed before humans were asked, in holds-first mode (spec §5.4). */
export interface HeldBranch {
  holdRef?: string;
  amount?: Money;
  /** The hold's horizon, or its first lease when it reports none. No commit after this. Absent: the hold reported no end. */
  expiresAt?: string;
}

export interface Plan {
  hatp: "0.1";
  txnId: string;
  initiator: string;
  onBehalfOf?: string;
  purpose?: string;
  deadline: string;
  /** Unset: the coordinator chooses from the clock (spec §5.4). */
  prepareOrder?: PrepareOrder;
  branches: Branch[];
  approvals?: ApprovalGroup[];
  tolerance?: { amountPercent?: number };
  /** How long a human needs to resolve a final step left in doubt (spec §5.3). */
  escalation?: {
    leadSeconds: number;
    /** holds-first only: when the coordinator escalates at the latest. */
    escalateBy?: string;
  };
  /** holds-first only: the holds as placed, written by the coordinator before humans sign (spec §5.4). */
  holds?: {
    /** Digest of the plan the holds were prepared under, before this block and the fitted deadlines were added. */
    basePlanDigest: string;
    branches: Record<string, HeldBranch>;
  };
  /**
   * Accepts the risk of more than one `final` branch (spec §5.3): run in Plan order, a later one can fail after
   * an earlier one took effect, leaving the transaction half done. Needs an approval group, and the ask says
   * which steps could end half done. Like Narayana's `allowMultipleLastResources`, it is off by default.
   */
  allowMultipleFinal?: boolean;
  /** The live session this plan was agreed on (spec/hatp-calls.md §6). Written by the call service. */
  fromCall?: string;
  /** txnId of the transaction this one recovers from (spec §6.5). */
  recoveryOf?: string;
  /** What the principal consented to in advance, should recovery be needed. */
  recovery?: {
    offSessionReauth?: { consented: boolean; maxAmount?: Money; mandateRef?: string };
  };
}

export type Phase = "quote" | "estimate" | "prepare" | "commit" | "abort" | "compensate" | "renew" | "tighten" | "execute" | "check";

export interface Receipt {
  type: "hatp.receipt";
  txnId: string;
  branchId: string;
  planDigest: string;
  phase: Phase;
  outcome: string;
  detail?: Record<string, unknown>;
  issuedAt: string;
  issuer: string;
  signature?: Signature;
}

/** The rule that kept a human from being eligible (spec §8.3). */
export type RoutingRule = "separation-of-duties" | "address" | "skill" | "authority" | "currency" | "assurance" | "offline";

export interface RoutedHuman {
  /** The human's id, or a stable pseudonym for humans who were not asked (spec §8.3). */
  id: string;
  result: "asked" | "eligible" | "excluded";
  rule?: RoutingRule;
  /** Why the rule fired, e.g. "limit 500 USD < 1000 USD". Left out when ids are pseudonyms. */
  detail?: string;
}

/** What a Human Gateway checked for one approval group, signed in its prepare receipt (spec §8.3). */
export interface Routing {
  address: string;
  requirement: Requirement;
  /** The plan's total per currency, before tolerance. */
  planTotals: Money[];
  /** The amounts authority was checked against. "absent": no amount check ran, which is not a pass. */
  checked: Money[] | "absent";
  /** Everyone the address matched. */
  humans: RoutedHuman[];
}

export interface Approval {
  type: "hatp.approval";
  txnId: string;
  groupId: string;
  planDigest: string;
  decision: "approve" | "reject";
  approver: string;
  routedVia: string[];
  routingReason?: string;
  authentication: {
    method: string;
    at: string;
    assurance: Assurance;
    /** Present when `assurance` is `human-signed`: the human's passkey signature over `approvalChallenge(this)`. */
    webauthn?: WebAuthnAssertion;
  };
  nonce: string;
  decidedAt: string;
  issuer: string;
  signature?: Signature;
}

/**
 * Something a compensate or final participant's dry run relied on (spec §7.1): a target resource at the
 * version it observed, and the credential scope it will act under. Commit fails closed if either changed.
 */
export interface Precondition {
  resource: string;
  version: string;
  scope?: string;
}

export interface Vote {
  /** `pending`: no decision yet. Ask again with `status` after `pollAfterSeconds` (spec §7.1, §7.7). */
  vote: "yes" | "no" | "pending";
  /** With `pending`: the earliest the coordinator should ask again. */
  pollAfterSeconds?: number;
  /** What the dry run observed. Also in the signed prepare receipt; the coordinator returns it at commit. */
  preconditions?: Precondition[];
  leaseExpiresAt?: string;
  /** Latest time the participant will honor the hold, renewals included. Absent: treat leaseExpiresAt as the horizon. */
  holdHorizon?: string;
  holdRef?: string;
  amount?: Money;
  reason?: { code: string; message: string };
  approvals?: Approval[];
  receipt: Receipt;
}

export interface Decision {
  type: "hatp.decision";
  txnId: string;
  planDigest: string;
  decision: "commit" | "abort";
  decidedAt: string;
  issuer: string;
  signature?: Signature;
}

export interface PrepareRequest {
  txnId: string;
  branchId: string;
  planDigest: string;
  plan: Plan;
  leaseSeconds: number;
  /**
   * The values behind the plan's seals this recipient needs (spec §8.6): a participant gets its own branch's, a
   * Human Gateway every branch's, so the approver sees them. Outside the plan digest.
   */
  disclosures?: Disclosures;
}

/** Ask a participant for its current vote on a branch that voted `pending` (spec §7.7). */
export interface StatusRequest {
  txnId: string;
  branchId: string;
  planDigest: string;
}

export interface PhaseRequest {
  txnId: string;
  branchId: string;
  planDigest: string;
  decisionRecord: Decision;
  /** Commit only: the preconditions from this branch's yes vote, returned unchanged. */
  preconditions?: Precondition[];
}

export interface CompensateRequest {
  txnId: string;
  branchId: string;
  planDigest: string;
  compensationToken: string;
}

export interface RenewRequest {
  txnId: string;
  branchId: string;
  planDigest: string;
  leaseSeconds: number;
}

export interface TightenRequest {
  txnId: string;
  branchId: string;
  planDigest: string;
  plan: Plan;
  /** New effective decideBy. Never later than the group's signed decideBy. */
  decideBy: string;
}

export interface Quote {
  amount?: Money;
  quoteRef: string;
  validUntil: string;
  /** How long a hold placed later may last, renewals included. */
  maxHoldSeconds?: number;
  receipt: Receipt;
}

export interface Estimate {
  /** Latest the approval group could still decide, in seconds from now, if every human asked times out. */
  worstCaseSeconds: number;
  receipt: Receipt;
}

export interface CommitResult {
  compensationToken?: string;
  /** The value behind `receipt.detail.effect` when it is sealed (spec §8.6). */
  disclosures?: Disclosures;
  receipt: Receipt;
}

/** What the binding that received a request knows about its sender, never what the request itself claims. */
export interface RequestContext {
  /** The authenticated caller: an agent id a trust guard verified (spec §4.6), or the transport's client id. */
  caller?: string;
}

/**
 * What a coordinator talks to. In-process objects implement it directly;
 * a JSON-RPC / MCP client binding implements it by sending hatp/txn/* requests.
 */
export interface Participant {
  id: string;
  /** Compensate and final branches: a signed dry run, before the plan is digested (spec §5.6). Changes nothing. */
  preview?(req: PrepareRequest, ctx?: RequestContext): Promise<PlanPreview>;
  quote?(req: PrepareRequest): Promise<Quote>;
  /** Human Gateways: worst-case decision time for an approval group (spec §7.9). */
  estimate?(req: PrepareRequest): Promise<Estimate>;
  /** Human Gateways: shorten an approval group's deadline to fit the tightest hold (spec §7.10). */
  tighten?(req: TightenRequest): Promise<{ decideBy: string; receipt: Receipt }>;
  prepare(req: PrepareRequest, ctx?: RequestContext): Promise<Vote>;
  /** The current vote for a branch that voted `pending`: the final vote once there is one (spec §7.7). */
  status?(req: StatusRequest): Promise<Vote>;
  commit(req: PhaseRequest): Promise<CommitResult>;
  abort(req: PhaseRequest): Promise<{ receipt: Receipt }>;
  compensate?(req: CompensateRequest): Promise<{ receipt: Receipt }>;
  renew?(req: RenewRequest): Promise<{ leaseExpiresAt: string; receipt: Receipt }>;
}

export type TxnState =
  | "ACTIVE"
  | "PREPARING"
  | "COMMITTING"
  | "COMMITTED"
  | "ABORTING"
  | "ABORTED"
  | "COMPENSATING"
  | "IN_DOUBT"
  | "NEEDS_ATTENTION";

export type BranchState =
  | "ENLISTED"
  | "PREPARED"
  | "VOTED_NO"
  | "COMMITTED"
  | "ABORTED"
  | "COMPENSATED"
  | "IN_DOUBT"
  | "FAILED";

export interface TxnEvent {
  seq: number;
  at: string;
  type: string;
  data: Record<string, unknown>;
  prevHash: string;
}

export interface TransactionRecord {
  type: "hatp.record";
  plan: Plan;
  planDigest: string;
  state: TxnState;
  branches: Record<string, BranchState>;
  approvals: Approval[];
  receipts: Receipt[];
  decision?: Decision;
  events: TxnEvent[];
  issuer: string;
  signature?: Signature;
  /** The values behind the plan's seals, by seal digest (spec §8.6). Outside the signature: erasing one leaves it valid. */
  disclosures?: Disclosures;
}

/**
 * A way out of a NEEDS_ATTENTION transaction that the coordinator offers but never performs
 * itself: each one is a new action that needs fresh consent (spec §6.5).
 */
export type RecoveryOption =
  /** The final step happened and every hold is still live: capture them. */
  | { kind: "capture-holds"; branches: string[] }
  /** The final step did not happen: release the holds and undo the compensate steps. */
  | { kind: "roll-back"; branches: string[] }
  /** Holds lapsed after the final step happened: a new transaction, with its own approval, to place them again. */
  | { kind: "linked-transaction"; recoveryOf: string; branches: string[]; payerPresent: boolean }
  /** Undo the final step, where its provider can (e.g. an airline's same-day void). */
  | { kind: "undo-final"; branchId: string };

export type HatpCode =
  | "PLAN_INVALID"
  | "PLAN_MISMATCH"
  | "TXN_UNKNOWN"
  | "INVALID_STATE"
  | "HOLD_EXPIRED"
  | "DEADLINE_EXCEEDED"
  | "AUTHORITY_INSUFFICIENT"
  | "QUORUM_UNREACHABLE"
  | "LOCK_CONFLICT"
  | "STALE_FENCING_TOKEN"
  | "COMPENSATION_FAILED"
  | "COMMIT_FAILED"
  | "PRECONDITION_CHANGED"
  | "NOT_SUPPORTED"
  /** The caller, or its right to make this request, could not be verified (spec §4.6). Says nothing about earlier attempts. */
  | "CALLER_UNTRUSTED"
  // Live sessions (spec/hatp-calls.md §7)
  | "CALL_UNKNOWN"
  | "MEDIA_INCOMPATIBLE"
  | "ACTION_MISMATCH"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_INVALID"
  // Journal (spec/hatp-journal.md J§11)
  | "UNDO_WINDOW_CLOSED"
  | "UNDO_CONFLICT"
  | "UNDO_VERSION_REQUIRED"
  | "UNDO_UNVERIFIED"
  | "OUTCOME_UNKNOWN"
  | "PREVIEW_STALE"
  | "UNDO_POLICY_BLOCKED"
  | "RUN_UNKNOWN";

/**
 * Whether an error is an answer that the effect did not happen. OUTCOME_UNKNOWN says it may have, and
 * CALLER_UNTRUSTED refuses only this attempt: an earlier one may have been let in and run (spec §5.3).
 */
export function provesNotPerformed(e: unknown): boolean {
  return e instanceof HatpError && e.code !== "OUTCOME_UNKNOWN" && e.code !== "CALLER_UNTRUSTED";
}

export class HatpError extends Error {
  code: HatpCode;
  constructor(code: HatpCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}
