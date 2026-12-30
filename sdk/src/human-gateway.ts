// Human Gateway: humans as transaction participants (spec §6.3, §8.4).
// Resolves human:// addresses, delivers asks over pluggable channels, escalates on SLA
// expiry, enforces quorum, and returns approvals signed over the plan digest.
import { amountProblem, exact, finalsProblem, halfDoneRisk, withTolerance } from "./amounts.ts";
import { nonce, planDigest, signObject } from "./crypto.ts";
import type { KeyRing, Signer } from "./crypto.ts";
import { actionAmount, actionChallenge, actionDigest } from "./actions.ts";
import type { Action, ActionApproval, ActionRequirement, AskApproveRequest, AskApproveResult } from "./actions.ts";
import { parseHumanAddress } from "./directory.ts";
import type { Directory } from "./directory.ts";
import { answerChallenge, answerDigest, answerProblem, questionDigest, questionProblem } from "./questions.ts";
import type { Answer, AnswerValue, AskQuestionRequest, AskQuestionResult, Question } from "./questions.ts";
import { approvalChallenge, passkeysOf, verifyAssertion } from "./webauthn.ts";
import { appendFileSync, readFileSync } from "node:fs";
import { setLongTimeout } from "./timers.ts";
import type { LongTimer } from "./timers.ts";
import { orgOf } from "./trust.ts";
import { HatpError } from "./types.ts";
import type { Effect, PreviewCertainty, ReversalPlan } from "./journal.ts";
import { branchPreview, planPreviewProblem } from "./previews.ts";
import { disclosureProblem, opened, sealsIn } from "./sealing.ts";
import type { Disclosures } from "./sealing.ts";
import type { Approval, ApprovalGroup, Assurance, Signature, CommitResult, Estimate, HatpCode, HumanCard, Money, Participant, PhaseRequest, Plan, PrepareRequest, Receipt, RequestContext, Routing, StatusRequest, TightenRequest, Vote, WebAuthnAssertion } from "./types.ts";

/** What a participant says committing its step will change (spec §5.6). Participant-written: channels label it so. */
export interface AskPreview {
  /** MUST be shown beside the effect: only `exact` is more than a prediction. */
  certainty: PreviewCertainty;
  effect?: Effect;
  /** The gateway checked the participant's signature (`participantKeys`). If false, channels MUST say it is unverified. */
  verified: boolean;
  /** A final step: if the result differs from the preview, it can't be undone. Channels SHOULD say so. */
  irreversible: boolean;
}

/** Decision-relevant content, always rendered from the structured plan (spec §10.3). */
export interface AskSummary {
  /**
   * The coordinator that sent this plan, as the gateway's trust guard verified it (spec §4.6). `unverified` lists
   * the names in the plan that are only its word, because they belong to another organisation. Channels MUST show
   * the coordinator when its organisation isn't the approver's own, and mark unverified names.
   */
  coordinator?: { id: string; org: string; unverified: ("initiator" | "onBehalfOf")[] };
  onBehalfOf?: string;
  /** The live session this plan came out of (spec/hatp-calls.md §6). What was said there approves nothing. */
  fromCall?: string;
  initiator: string;
  deadline: string;
  decideBy: string;
  lines: { participant: string; tool: string; arguments: Record<string, unknown>; amount?: Money; settles?: string[]; tier: string; preview?: AskPreview }[];
  /**
   * For a plan that accepts more than one final step (`allowMultipleFinal`, spec §5.3): for each final step after
   * the first, the irreversible steps that will already have happened if it fails. Channels MUST show it.
   */
  halfDone?: { ifFails: { participant: string; tool: string }; leavesDone: { participant: string; tool: string }[] }[];
  totals: Money[];
  /** The most this approval allows: `totals` plus tolerance on anything not yet held. Equal to `totals` when nothing can move (spec §10.3). */
  maxTotals: Money[];
  /**
   * For a Reversal Plan (J§8.4): what will be undone, what will remain, and who used the values being changed.
   * Every `effect` and `sideEffects` text here is participant-written; `reason` (in `agentProvidedText`) is not.
   */
  reversal?: {
    reversalOf: string;
    requestedBy: string;
    branches: { participant: string; entryId: string; effect: string; sideEffects?: string[]; cost?: Money; force: boolean; via?: "api" | "ui" }[];
    notReversible: { entryId: string; reason: string; summary?: string }[];
    unresolved: { entryId: string; problems: string[]; summary?: string }[];
    readSince: { runId: string; entryId: string; agent?: string; source: "declared" | "inferred"; summary?: string }[];
    unseenMemory: { agent: string; memory: "unrecorded" | "unknown" }[];
  };
}

export interface Ask {
  askId: string;
  txnId: string;
  groupId: string;
  planDigest: string;
  requirement: ApprovalGroup["requirement"];
  summary: AskSummary;
  /** Free text written by the agent. Channels MUST show it separately, labelled as agent-provided. */
  agentProvidedText?: string;
  routedVia: string[];
  /** The approval's nonce, fixed before the human decides so a passkey can sign over it. */
  nonce: string;
  /** WebAuthn challenge (base64url) for each decision: `approvalChallenge` over this ask (spec §8.4). */
  challenges: { approve: string; reject: string };
  /** Minimum assurance the group needs; `human-signed` means approve only counts with a passkey assertion. */
  assurance: Assurance;
}

export interface HumanDecision {
  decision: "approve" | "reject";
  /** How the human was authenticated at decision time, e.g. "webauthn", "slack-sso". */
  method: string;
  /**
   * A passkey assertion over `ask.challenges[decision]`. The gateway verifies it against the human's card
   * and only then records the approval as `human-signed`.
   */
  webauthn?: WebAuthnAssertion;
  /** Set by the gateway when it adapts a `HumanAnswer` to a decision; channels don't set it. */
  answer?: AnswerValue;
  /** @deprecated Ignored: the gateway derives assurance from `webauthn`. */
  assurance?: Assurance;
}

/** An ask to approve one MCP tool call, outside any transaction (Human Gateway SEP §5). */
export interface ActionAsk {
  askId: string;
  /** Channels render the ask from this: server, tool, arguments, and payment when present (SEP §5.2, step 3). */
  action: Action;
  actionDigest: string;
  /** The gated server the approval is for: `action.server`. */
  audience: string;
  requirement: ActionRequirement;
  /** The amount authority was checked against, read from the action itself (`amountFrom`). */
  amount?: Money;
  decideBy: string;
  /** Free text written by the agent. Channels MUST show it separately, labelled as agent-provided. */
  agentProvidedText?: string;
  routedVia: string[];
  nonce: string;
  /** When an approval given in this ask stops being valid. Fixed now, because the passkey signs it (SEP §7.1). */
  expiresAt: string;
  /** WebAuthn challenge (base64url) for each decision: `actionChallenge` over this ask. */
  challenges: { approve: string; reject: string };
  assurance: Assurance;
}

/** A question to one human (spec/hatp-asks.md). The whole question is requester-written: channels label it so. */
export interface QuestionAsk {
  askId: string;
  question: Question;
  questionDigest: string;
  decideBy: string;
  agentProvidedText?: string;
  routedVia: string[];
  /** Goes into `answerChallenge`, which the channel computes once the human has answered. */
  nonce: string;
  audience?: string;
  assurance: Assurance;
}

/** What a human did with a question. A decline hands it to the next eligible human. */
export interface HumanAnswer {
  status: "answered" | "declined";
  answer?: AnswerValue;
  method: string;
  /** A passkey assertion over `answerChallenge` for this ask, this human and this answer. */
  webauthn?: WebAuthnAssertion;
}

/** What a withdrawn ask was about: a transaction vote, one tool call, or a question. */
export type LateSubject =
  | { kind: "vote"; txnId: string; groupId: string; planDigest: string }
  | { kind: "action"; actionDigest: string; audience: string }
  | { kind: "question"; questionDigest: string };

/** Why the gateway stopped waiting for a human. */
export type WithdrawnBecause = "deadline" | "sla" | "cancelled" | "decided" | "transaction-ended";

/**
 * A decision that reached the gateway after it had withdrawn the ask (issue #101). The gateway records who
 * acted, what they did and when, and signs that it received it. It is never an Approval or an Answer: it
 * authorises nothing and never counts toward a quorum, and an approval gate refuses it.
 */
export interface LateDecision {
  type: "hatp.late-decision";
  askId: string;
  subject: LateSubject;
  human: string;
  decision: "approve" | "reject" | "answered" | "declined";
  /** For an answered question: the digest of what the human answered. */
  answerDigest?: string;
  /** How the channel says the human was authenticated. Not verified: the decision counts for nothing. */
  method: string;
  withdrawnAt: string;
  withdrawnBecause: WithdrawnBecause;
  receivedAt: string;
  counted: false;
  issuer: string;
  signature?: Signature;
}

/**
 * One line of a gateway's log: what a restarted gateway needs to answer `status`, keep its votes, and still
 * record late decisions (`recover`). `until` and `at` are epoch milliseconds.
 */
export type GatewayLogItem =
  | { kind: "pending"; key: string; req: PrepareRequest; until: number; caller?: string }
  | { kind: "vote"; key: string; vote: Vote; until: number }
  | { kind: "ended"; key: string }
  | { kind: "withdrawn"; askId: string; subject: LateSubject; human: string; at: number; because: WithdrawnBecause }
  | { kind: "late"; record: LateDecision };

/** Durable gateway log. Each item MUST be stored before the gateway answers the request that caused it. */
export interface GatewayLog {
  append(item: GatewayLogItem): void;
}

/** Appends one JSON line per item with a synchronous write, so a crash cannot lose a logged vote. */
export class GatewayFileLog implements GatewayLog {
  path: string;
  constructor(path: string) {
    this.path = path;
  }
  append(item: GatewayLogItem) {
    appendFileSync(this.path, JSON.stringify(item) + "\n");
  }
}

/** Reads a GatewayFileLog back for `recover`. A torn last line, from a crash mid-write, is skipped. */
export function readGatewayLog(path: string): GatewayLogItem[] {
  const out: GatewayLogItem[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as GatewayLogItem);
    } catch {
      // only the last line can be torn
    }
  }
  return out;
}

/** What `recover` restored. */
export interface GatewayRecovery {
  /** Deferred votes already decided before the restart: `status` answers them again. */
  votes: string[];
  /** Deferred votes still open at the restart. Their asks died with the process, so the humans are asked again. */
  reasked: string[];
  withdrawn: number;
  late: number;
}

export interface HumanChannel {
  /** Deliver the ask and resolve when the human decides. Must stop waiting when `signal` aborts. */
  deliver(ask: Ask, human: HumanCard, signal: AbortSignal): Promise<HumanDecision>;
  /** Deliver an ask to approve a single tool call (SEP §5). Without it, the gateway answers `askApprove` with NOT_SUPPORTED. */
  deliverAction?(ask: ActionAsk, human: HumanCard, signal: AbortSignal): Promise<HumanDecision>;
  /** Deliver a question (choose, form, text). Without it, the gateway answers `askQuestion` with NOT_SUPPORTED. */
  deliverQuestion?(ask: QuestionAsk, human: HumanCard, signal: AbortSignal): Promise<HumanAnswer>;
  /** Optional: tell humans how the transaction ended. */
  notify?(event: { txnId: string; groupId: string; outcome: "committed" | "aborted" }): void;
}

export interface HumanGatewayOptions {
  id: string;
  signer: Signer;
  directory: Directory;
  channel: HumanChannel;
  /**
   * Participants' keys. With them, a plan carrying a preview its participant didn't sign gets PLAN_INVALID, and asks
   * mark previews `verified` (spec §5.6). Without them, previews are shown as unverified.
   */
  participantKeys?: KeyRing;
  /** Milliseconds per SLA second. Default 1000; tests and demos shrink it. */
  msPerSecond?: number;
  now?: () => number;
  log?: (msg: string) => void;
  /**
   * Answer `prepare` with a `pending` vote when no decision arrives within `afterMs` (default 0), instead of
   * holding the request open while humans decide. The coordinator then polls `status` no sooner than
   * `pollAfterSeconds` (default 30). Without it, `prepare` returns only once the humans decide.
   */
  pending?: { afterMs?: number; pollAfterSeconds?: number };
  /**
   * For records read outside the organisation: a stable pseudonym for each human who was not asked.
   * Their exclusion `detail` is dropped too, since a limit identifies a person (spec §8.3).
   */
  pseudonym?: (id: string) => string;
  /**
   * How long, in real seconds, the gateway remembers a withdrawn ask so that a decision arriving after it
   * can still be recorded with `recordLate`. Default 86 400.
   */
  lateWindowSeconds?: number;
  /** Called with each late decision the gateway records, for an audit log that outlives the process. */
  onLateDecision?: (record: LateDecision) => void;
  /**
   * Durable log, so a restarted gateway keeps its deferred votes, withdrawn asks and late decisions
   * (`recover`). Without it they live in memory only. `GatewayFileLog` writes one.
   */
  stateLog?: GatewayLog;
  /**
   * How long an action approval stays valid after the latest moment its ask could be decided: the end of
   * that human's SLA, or `decideBy` if sooner. Real seconds, not SLA seconds. Default 600 (SEP §5.4).
   */
  actionApprovalTtlSeconds?: number;
}

/** Who sent an ask, as the gateway's transport authenticated them. That person never approves it (SEP §5.2, step 2). */
export interface AskContext {
  principal?: string;
  /** Aborting it withdraws every open ask: the requester cancelled the request or its task. */
  signal?: AbortSignal;
}

/** The plan's declared amounts, summed per currency. An amount is stated once, on the branch where the cost arises (spec §5.1). */
export function planTotals(plan: Plan): Money[] {
  const totals = new Map<string, number>();
  for (const b of plan.branches) {
    if (b.amount) totals.set(b.amount.currency, (totals.get(b.amount.currency) ?? 0) + b.amount.value);
  }
  return [...totals].map(([currency, value]) => ({ currency, value: exact(value) }));
}

/**
 * The amounts a group's authority is checked against, derived from the plan because the agent wrote
 * `requirement` (spec §6.3). Tolerance is included, since a hold may come in that far above plan.
 * A stated requirement may ask for more than the plan totals, never less.
 */
export function authorityAmounts(plan: Plan, group: ApprovalGroup): Money[] {
  // Checked here too: the gateway doesn't rely on the coordinator having validated the plan.
  const problem = amountProblem(plan);
  if (problem) throw new HatpError("PLAN_INVALID", problem);
  const stated = group.requirement.amount;
  const totals = planTotals(plan);
  if (stated) {
    const other = totals.find((t) => t.currency !== stated.currency);
    if (other) throw new HatpError("PLAN_INVALID", `group ${group.groupId}: requirement is in ${stated.currency}, the plan also spends ${other.currency}`);
    const total = totals[0]?.value ?? 0;
    if (stated.value < total) throw new HatpError("PLAN_INVALID", `group ${group.groupId}: requirement ${stated.value} ${stated.currency} is below the plan total ${total}`);
  }
  const amounts = totals.map((t) => ({ currency: t.currency, value: withTolerance(t.value, plan.tolerance?.amountPercent) }));
  if (!stated) return amounts;
  return [{ currency: stated.currency, value: Math.max(stated.value, amounts[0]?.value ?? 0) }];
}

/**
 * What a group's routing must say it checked, recomputed from the plan alone, so a verifier gets
 * the same answer as the gateway. `failure` is the plan's own fault: no amount check ran.
 */
export function routingCheck(plan: Plan, group: ApprovalGroup): Pick<Routing, "address" | "requirement" | "planTotals" | "checked"> & { failure?: { code: HatpCode; message: string } } {
  const base = { address: group.address.split("?")[0], requirement: group.requirement, planTotals: amountProblem(plan) ? [] : planTotals(plan) };
  try {
    const amounts = authorityAmounts(plan, group);
    return { ...base, checked: amounts.length ? amounts : "absent" };
  } catch (e) {
    if (!(e instanceof HatpError)) throw e;
    return { ...base, checked: "absent", failure: { code: e.code, message: e.message } };
  }
}

export function summarize(plan: Plan, group: ApprovalGroup, disclosures?: Disclosures, participantKeys?: KeyRing): AskSummary {
  if ((plan as { hatp: string }).hatp === "0.3") return summarizeReversal(plan as unknown as ReversalPlan, group);
  // holds-first: the real held amounts are in the signed plan, so those are what the human sees.
  const held = (b: Plan["branches"][number]) => plan.holds?.branches[b.branchId]?.amount;
  const sum = (amountOf: (b: Plan["branches"][number]) => Money | undefined) => {
    const totals = new Map<string, number>();
    for (const b of plan.branches) {
      const m = amountOf(b);
      if (m) totals.set(m.currency, (totals.get(m.currency) ?? 0) + m.value);
    }
    return [...totals].map(([currency, value]) => ({ currency, value: exact(value) }));
  };
  // Whether each preview is what it claims was settled before this ask was rendered (decideVote).
  const previewOf = (b: Plan["branches"][number]): { preview?: AskPreview } => {
    const p = branchPreview(b, disclosures);
    return p ? { preview: { certainty: p.certainty, effect: p.effect, verified: !!participantKeys, irreversible: b.tier === "final" } } : {};
  };
  const shown = (b: Plan["branches"][number]) => held(b) ?? b.amount;
  const most = (b: Plan["branches"][number]) => held(b) ?? (b.amount && { ...b.amount, value: withTolerance(b.amount.value, plan.tolerance?.amountPercent) });
  return {
    onBehalfOf: plan.onBehalfOf,
    ...(plan.fromCall !== undefined ? { fromCall: plan.fromCall } : {}),
    initiator: plan.initiator,
    deadline: plan.deadline,
    decideBy: group.decideBy,
    lines: plan.branches.map((b) => ({ participant: b.participant, tool: b.operation.tool, arguments: opened(b.operation.arguments, disclosures), amount: shown(b), settles: b.settles, tier: b.tier, ...previewOf(b) })),
    totals: sum(shown),
    maxTotals: sum(most),
    ...(plan.allowMultipleFinal ? { halfDone: halfDoneRisk(plan).map((r) => ({ ifFails: step(r.ifFails), leavesDone: r.leavesDone.map(step) })) } : {}),
  };
  function step(id: string) {
    const b = plan.branches.find((x) => x.branchId === id)!;
    return { participant: b.participant, tool: b.operation.tool };
  }
}

/** A Reversal Plan's ask: rendered from its structured branches, as for any Plan (§10.3). */
function summarizeReversal(plan: ReversalPlan, group: ApprovalGroup): AskSummary {
  const costs = new Map<string, number>();
  for (const b of plan.branches) if (b.cost) costs.set(b.cost.currency, (costs.get(b.cost.currency) ?? 0) + b.cost.value);
  const totals = [...costs].map(([currency, value]) => ({ currency, value: exact(value) }));
  return {
    onBehalfOf: plan.onBehalfOf, initiator: plan.initiator, deadline: plan.deadline, decideBy: group.decideBy,
    lines: plan.branches.map((b) => ({ participant: b.participant, tool: "undo", arguments: { entry: b.operation.undo, ...(b.operation.force ? { force: true } : { ifVersion: b.operation.ifVersion }) }, amount: b.cost, tier: "compensate" })),
    totals, maxTotals: totals,
    reversal: {
      reversalOf: plan.reversalOf, requestedBy: plan.requestedBy,
      branches: plan.branches.map((b) => ({ participant: b.participant, entryId: b.operation.undo, effect: b.effect, sideEffects: b.sideEffects, cost: b.cost, force: !!b.operation.force, via: b.via })),
      notReversible: plan.notReversible ?? [], unresolved: plan.unresolved ?? [], readSince: plan.readSince ?? [], unseenMemory: plan.unseenMemory ?? [],
    },
  };
}

/**
 * Escalation order: the delegates of the human who just missed their SLA come first, then the
 * remaining candidates in rank order. Each human is asked at most once per approval group.
 */
export function escalationOrder(directory: Directory, candidates: string[]) {
  const used = new Set<string>();
  return (after?: string): string | undefined => {
    const delegates = after ? directory.get(after)?.delegates ?? [] : [];
    const pick = [...delegates.filter((d) => candidates.includes(d)), ...candidates].find((id) => !used.has(id));
    if (pick) used.add(pick);
    return pick;
  };
}

/**
 * Worst-case SLA seconds before an approval group stops waiting, assuming every human asked
 * times out: each of the `required` slots walks the escalation chain in parallel (spec §6.3).
 */
export function escalationWorstCase(directory: Directory, candidates: string[], required: number): number {
  const next = escalationOrder(directory, candidates);
  const sla = (id: string) => directory.get(id)?.sla?.decideSeconds ?? 900;
  const slots = Array.from({ length: required }, () => {
    const human = next();
    return { human, end: human ? sla(human) : 0 };
  });
  for (;;) {
    const active = slots.filter((s) => s.human);
    if (!active.length) break;
    const s = active.reduce((a, b) => (b.end < a.end ? b : a)); // the next ask to time out escalates first
    s.human = next(s.human);
    if (s.human) s.end += sla(s.human);
  }
  return Math.max(0, ...slots.map((s) => s.end));
}

export type HumanGateway = Participant & {
  /** Asks eligible humans to approve one tool call and returns their signed Approvals (SEP §5). */
  askApprove(req: AskApproveRequest, ctx?: AskContext): Promise<AskApproveResult>;
  /** Asks eligible humans a question and returns their signed Answers (spec/hatp-asks.md). */
  askQuestion(req: AskQuestionRequest, ctx?: AskContext): Promise<AskQuestionResult>;
  /**
   * Records a decision a channel received for an ask the gateway had already withdrawn: after `decideBy`,
   * after the human's SLA passed and the ask moved on, or after the request was cancelled. Returns the
   * signed record, so the channel can tell the human their decision was recorded but not counted, and why
   * (`withdrawnBecause`), as the spec asks (hatp-asks.md §8.1). It never becomes an Approval or Answer and never changes an outcome. Throws `TXN_UNKNOWN`
   * for an ask that is still open, was never withdrawn, or was withdrawn longer ago than `lateWindowSeconds`.
   */
  recordLate(askId: string, decision: HumanDecision | HumanAnswer): LateDecision;
  /**
   * Restores what a previous process logged in `stateLog`: settled deferred votes, withdrawn asks and late
   * decisions. A deferred vote that was still open is asked again, under its signed deadline. Call once,
   * before serving requests.
   */
  recover(items: GatewayLogItem[]): GatewayRecovery;
  /** Late decisions recorded so far, optionally for one transaction, tool call or question. */
  lateDecisions(filter?: { txnId?: string; actionDigest?: string; questionDigest?: string }): LateDecision[];
  /**
   * Calls `listener` with each late decision as it is recorded, so a binding can tell the requester whose ask it
   * was (hatp-asks.md §8.1). Returns a function that stops it.
   */
  onLate(listener: (record: LateDecision) => void): () => void;
  /** Exposed for demos and tests: approval branches still being asked, and tightened deadlines held. */
  inspect(): { inflight: string[]; cutoffs: string[] };
};

export function createHumanGateway(opts: HumanGatewayOptions): HumanGateway {
  const now = opts.now ?? Date.now;
  const msPerSecond = opts.msPerSecond ?? 1000;
  const log = opts.log ?? (() => {});
  const inflight = new Map<string, { ctl: AbortController; reschedule(): void }>();
  // Effective decideBy per approval branch, once a coordinator has tightened it (spec §7.10).
  // Kept even before prepare arrives, so a tighten that overtakes its prepare still applies.
  // `until` is the signed decideBy: past it the entry can never matter, so tighten prunes it.
  const cutoffs = new Map<string, { at: number; until: number }>();
  // Asks the gateway stopped waiting on, kept for lateWindowSeconds so a late click can still be recorded.
  const withdrawn = new Map<string, { subject: LateSubject; human: string; at: number; because: WithdrawnBecause }>();
  const late: LateDecision[] = [];
  const lateListeners = new Set<(record: LateDecision) => void>();
  const lateWindowMs = (opts.lateWindowSeconds ?? 86_400) * 1000;
  const persist = (item: GatewayLogItem) => opts.stateLog?.append(item);
  const withdraw = (askId: string, entry: { subject: LateSubject; human: string; because: WithdrawnBecause }) => {
    for (const [k, w] of withdrawn) if (w.at + lateWindowMs < now()) withdrawn.delete(k);
    const at = now();
    withdrawn.set(askId, { ...entry, at });
    persist({ kind: "withdrawn", askId, ...entry, at });
  };
  const becauseOf = (signal: AbortSignal): WithdrawnBecause => {
    const r = signal.reason;
    return r === "deadline" || r === "cancelled" || r === "decided" || r === "transaction-ended" ? r : "cancelled";
  };

  const receipt = (phase: Receipt["phase"], r: { txnId: string; branchId: string; planDigest: string }, outcome: string, detail?: Record<string, unknown>) =>
    signObject<Receipt>({ type: "hatp.receipt", txnId: r.txnId, branchId: r.branchId, planDigest: r.planDigest, phase, outcome, detail, issuedAt: new Date(now()).toISOString(), issuer: opts.id }, opts.signer);

  // Settles on its own when the ask is withdrawn, so a channel that ignores `signal` can't hold the gateway forever.
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<"timeout">((resolve) => {
      if (signal.aborted) return resolve("timeout");
      const t = setLongTimeout(() => resolve("timeout"), ms);
      signal.addEventListener("abort", () => { t.clear(); resolve("timeout"); }, { once: true });
    });

  const bumpLoad = (id: string, delta: number) => {
    const c = opts.directory.get(id);
    if (c) opts.directory.setLive(id, { open: Math.max(0, (c.capacity?.open ?? 0) + delta) });
  };

  // Separation of duties: the person the agent acts for never approves their own request.
  function resolveGroup(req: PrepareRequest): { group: ApprovalGroup; candidates: string[]; routing: Routing; failure?: { code: HatpCode; message: string } } {
    const groupId = req.branchId.replace(/^approval:/, "");
    const group = req.plan.approvals?.find((g) => g.groupId === groupId);
    if (!group) throw new HatpError("TXN_UNKNOWN", `no approval group ${groupId}`);
    const { failure, ...check } = routingCheck(req.plan, group);
    if (failure) return { group, candidates: [], routing: { ...check, humans: [] }, failure };
    // Checked here too, not left to the coordinator: nobody is asked to approve a plan that can end half done unawares.
    const finals = (req.plan as { hatp: string }).hatp === "0.1" ? finalsProblem(req.plan) : undefined;
    if (finals) return { group, candidates: [], routing: { ...check, humans: [] }, failure: { code: "PLAN_INVALID", message: finals } };
    const exclude = req.plan.onBehalfOf ? [req.plan.onBehalfOf] : [];
    const result = opts.directory.evaluate({ address: group.address, requirement: group.requirement, amounts: check.checked === "absent" ? [] : check.checked, exclude, deadline: group.decideBy, assurance: group.assurance, now: now() });
    const candidates = result.candidates.map((c) => c.id);
    const humans = result.evaluated.map((h): Routing["humans"][number] => (h.excluded ? { id: h.id, result: "excluded", ...h.excluded } : { id: h.id, result: "eligible" }));
    const short = candidates.length < group.quorum.required ? { code: "QUORUM_UNREACHABLE" as const, message: `need ${group.quorum.required}, found ${candidates.length}` } : undefined;
    return { group, candidates, routing: { ...check, humans }, failure: result.shortfall ?? short };
  }

  /** The routing as signed: who was asked is known by now, and humans not asked may be pseudonymous. */
  const signedRouting = (routing: Routing, asked: Set<string>): Routing => ({
    ...routing,
    humans: routing.humans.map((h) => {
      if (asked.has(h.id)) return { id: h.id, result: "asked" };
      if (!opts.pseudonym) return h;
      const { detail: _detail, ...coarse } = h;
      return { ...coarse, id: opts.pseudonym(h.id) };
    }),
  });

  // Deferred votes (spec §7.1, §7.7): a decision still open after `pending.afterMs` is answered with a
  // signed `pending` vote; the asks keep running and `status` hands over the final vote.
  const deferred = new Map<string, { vote?: Vote; settled: Promise<Vote>; until: number }>(); // see Deferred
  // After the outcome, a deferred vote is kept until its group's signed deadline, so a repeated prepare
  // gets the same answer instead of a second round of asks; then it is forgotten.
  const forget = (key: string) => {
    const entry = deferred.get(key);
    if (!entry) return;
    persist({ kind: "ended", key });
    setLongTimeout(() => deferred.delete(key), entry.until - now(), { unref: true });
  };
  type Deferred = { vote?: Vote; settled: Promise<Vote>; until: number };
  // Once a vote has been deferred, its outcome is logged when it settles, so `status` survives a restart.
  const settleLogged = (key: string, entry: Deferred) =>
    entry.settled.then((v) => { entry.vote = v; persist({ kind: "vote", key, vote: v, until: entry.until }); }, () => {});
  const pendingVote = (req: PrepareRequest | StatusRequest): Vote => {
    const pollAfterSeconds = opts.pending?.pollAfterSeconds ?? 30;
    return { vote: "pending", pollAfterSeconds, receipt: receipt("prepare", req, "pending", { pollAfterSeconds }) };
  };

  /**
   * Asks humans until `required` of them decide (spec §6.3): one slot per required approver, each escalating
   * to a delegate or the next candidate when someone misses their SLA, or when a decision fails verification.
   * Shared by transaction votes and single-action asks, which differ only in the ask a channel shows and
   * the approval they sign.
   */
  async function askUntilDecided<A>(o: {
    candidates: string[];
    required: number;
    rejectPolicy?: "any" | "majority";
    /** `escalate`: a rejection (a declined question) hands the slot to the next human instead of ending it. */
    onReject?: "stop" | "escalate";
    /** Filled with the humans who declined, when `onReject` is `escalate`. */
    declined?: string[];
    ctl: AbortController;
    asked: Set<string>;
    root: string;
    assurance?: Assurance;
    /** One ask to one human: the challenge a passkey signs for a decision, delivery, and the signed result. */
    open(human: string, card: HumanCard, o: { slot: number; routedVia: string[]; nonce: string; slaMs: number }): {
      askId: string;
      subject: LateSubject;
      challenge(result: HumanDecision): string;
      /** Why a decision can't be accepted as given (an answer that doesn't fit its question), or undefined. */
      accept?(result: HumanDecision): string | undefined;
      deliver(signal: AbortSignal): Promise<HumanDecision>;
      sign(result: HumanDecision, reasons: string[], assurance: Assurance): A;
    };
  }): Promise<{ approvals: A[]; rejected: number }> {
    const pickNext = escalationOrder(opts.directory, o.candidates);
    const runSlot = async (slot: number): Promise<{ value: A; rejected: boolean } | null> => {
      const routedVia = [o.root];
      const reasons: string[] = [];
      let human = pickNext();
      while (human && !o.ctl.signal.aborted) {
        const card = opts.directory.get(human)!;
        routedVia.push(human);
        o.asked.add(human);
        const h = human;
        const slaMs = (card.sla?.decideSeconds ?? 900) * msPerSecond;
        const session = o.open(h, card, { slot, routedVia: [...routedVia], nonce: nonce(), slaMs });
        const askCtl = new AbortController();
        const onAbort = () => askCtl.abort();
        o.ctl.signal.addEventListener("abort", onAbort, { once: true });
        log(`ask → ${h} (SLA ${card.sla?.decideSeconds ?? 900}s)`);
        bumpLoad(h, +1);
        const result = await Promise.race([session.deliver(askCtl.signal), sleep(slaMs, askCtl.signal)]).catch(() => "timeout" as const);
        bumpLoad(h, -1);
        askCtl.abort();
        o.ctl.signal.removeEventListener("abort", onAbort);

        if (result === "timeout") {
          withdraw(session.askId, { subject: session.subject, human: h, because: o.ctl.signal.aborted ? becauseOf(o.ctl.signal) : "sla" });
          if (o.ctl.signal.aborted) return null;
          reasons.push(`${h} did not decide within SLA`);
          log(`⏱  ${h} missed SLA, escalating`);
          human = pickNext(h);
          continue;
        }
        if (result.decision === "reject" && o.onReject === "escalate") {
          reasons.push(`${h} declined`);
          o.declined?.push(h);
          log(`↷  ${h} declined, escalating`);
          human = pickNext(h);
          continue;
        }
        // Human-signed only when the passkey assertion verifies against a key on the human's own card.
        let assurance: Assurance = "gateway-attested";
        let refused = session.accept?.(result);
        if (refused) {
          // a malformed decision says nothing about the human: ask the next one
        } else if (result.webauthn) {
          const key = passkeysOf(card).find((k) => k.kid === result.webauthn!.kid);
          refused = key ? verifyAssertion(result.webauthn, key, session.challenge(result)) : `${result.webauthn.kid} is not on ${h}'s card`;
          assurance = "human-signed";
        } else if (o.assurance === "human-signed" && result.decision === "approve") {
          refused = "approved without a passkey";
        }
        if (refused) {
          reasons.push(`${h}'s decision was not accepted: ${refused}`);
          log(`✗  ${h}: ${refused}, escalating`);
          human = pickNext(h);
          continue;
        }
        return { value: session.sign(result, reasons, assurance), rejected: result.decision === "reject" };
      }
      return null;
    };

    const approvals: A[] = [];
    let rejected = 0;
    const majority = o.rejectPolicy === "majority";
    await Promise.all(
      Array.from({ length: o.required }, (_, i) =>
        runSlot(i).then((r) => {
          if (!r) return;
          approvals.push(r.value);
          if (r.rejected) {
            rejected++;
            if (!majority || rejected > o.required / 2) o.ctl.abort("decided"); // stop asking others
          }
        }),
      ),
    );
    return { approvals, rejected };
  }

  async function decideVote(req: PrepareRequest, from: RequestContext = {}): Promise<Vote> {
    const org = from.caller?.startsWith("agent://") ? orgOf(from.caller) : undefined;
    // Signed into the receipt too: the plan itself doesn't say which coordinator sent it.
    const coordinator = org ? from.caller : undefined;
    const no = (code: string, message: string, routing?: Routing): Vote => ({ vote: "no", reason: { code, message }, receipt: receipt("prepare", req, "no", { code, routing, coordinator }) });
    if (planDigest(req.plan) !== req.planDigest) return no("PLAN_MISMATCH", "plan digest does not match plan");
    // A human approves only what they can see: every sealed value must be disclosed to the gateway (spec §8.6).
    for (const b of (req.plan as Plan).branches ?? []) {
      for (const s of sealsIn([b.operation?.arguments, b.preview])) {
        const problem = disclosureProblem(s, req.disclosures?.[s]);
        if (problem) return no("PLAN_MISMATCH", `branch ${b.branchId}'s values are sealed: ${problem}`);
      }
      // Nor are they shown a preview that isn't the participant's own, for exactly this branch (spec §5.6).
      const preview = b.preview === undefined ? undefined : planPreviewProblem(branchPreview(b, req.disclosures)!, req.plan, b, { keys: opts.participantKeys });
      if (preview) return no("PLAN_INVALID", `branch ${b.branchId}'s preview: ${preview}`);
    }
    let group: ApprovalGroup;
    let candidates: string[];
    let routing: Routing;
    let failure: { code: HatpCode; message: string } | undefined;
    try {
      ({ group, candidates, routing, failure } = resolveGroup(req));
    } catch (e) {
      return no(e instanceof HatpError ? e.code : "QUORUM_UNREACHABLE", (e as Error).message);
    }
    const asked = new Set<string>();
    if (failure) return no(failure.code, failure.message, signedRouting(routing, asked));
    const groupId = group.groupId;
    const required = group.quorum.required;

    const key = `${req.txnId}/${req.branchId}`;
    const signedDecideBy = Date.parse(group.decideBy);
    const decideBy = () => Math.min(signedDecideBy, cutoffs.get(key)?.at ?? Infinity);
    const txnCtl = new AbortController();
    let deadline: LongTimer | undefined;
    let expired = false;
    const reschedule = () => {
      deadline?.clear();
      deadline = setLongTimeout(() => {
        expired = true;
        txnCtl.abort("deadline");
      }, decideBy() - now());
    };
    inflight.set(key, { ctl: txnCtl, reschedule });
    const roleAddress = group.address.split("?")[0];
    const summary = summarize(req.plan, group, req.disclosures, opts.participantKeys);
    if (org) summary.coordinator = { id: from.caller!, org, unverified: (["initiator", "onBehalfOf"] as const).filter((k) => req.plan[k] !== undefined && orgOf(req.plan[k]) !== org) };

    reschedule();
    const { approvals, rejected } = await askUntilDecided<Approval>({
      candidates, required, rejectPolicy: group.rejectPolicy, ctl: txnCtl, asked, root: roleAddress, assurance: group.assurance,
      open: (human, card, { slot, routedVia, nonce: askNonce }) => {
        const challenge = (decision: "approve" | "reject") => approvalChallenge({ txnId: req.txnId, groupId, planDigest: req.planDigest, decision, approver: human, nonce: askNonce });
        const ask: Ask = {
          askId: `${req.txnId}:${groupId}:${slot}:${routedVia.length}`,
          txnId: req.txnId, groupId, planDigest: req.planDigest, requirement: group.requirement,
          summary: { ...summary, decideBy: new Date(decideBy()).toISOString() }, agentProvidedText: req.plan.purpose, routedVia,
          nonce: askNonce, challenges: { approve: challenge("approve"), reject: challenge("reject") }, assurance: group.assurance ?? "gateway-attested",
        };
        return {
          askId: ask.askId,
          subject: { kind: "vote", txnId: req.txnId, groupId, planDigest: req.planDigest },
          challenge: (r) => challenge(r.decision),
          deliver: (signal) => opts.channel.deliver(ask, card, signal),
          sign: (result, reasons, assurance) => {
            const decidedAt = new Date(now()).toISOString();
            return signObject<Approval>(
              {
                type: "hatp.approval", txnId: req.txnId, groupId, planDigest: req.planDigest,
                decision: result.decision, approver: human, routedVia,
                routingReason: reasons.length ? reasons.join("; ") : undefined,
                authentication: { method: result.webauthn ? "webauthn" : result.method, at: decidedAt, assurance, webauthn: result.webauthn },
                nonce: askNonce, decidedAt, issuer: opts.id,
              },
              opts.signer,
            );
          },
        };
      },
    });
    deadline?.clear();
    inflight.delete(key);
    cutoffs.delete(key);

    const approved = approvals.filter((a) => a.decision === "approve").length;
    if (approved >= required && rejected === 0) {
      return { vote: "yes", approvals, receipt: receipt("prepare", req, "yes", { approvers: approvals.map((a) => a.approver), routing: signedRouting(routing, asked), coordinator }) };
    }
    const code = rejected > 0 ? "REJECTED" : expired ? "DEADLINE_EXCEEDED" : "QUORUM_UNREACHABLE";
    return { ...no(code, `${approved}/${required} approvals, ${rejected} rejections`, signedRouting(routing, asked)), approvals };
  }

  // Single-action asks (SEP §5): the same routing, escalation and passkey checks as a transaction vote,
  // but the approval binds one tools/call through its action digest, is addressed to the gated server,
  // and expires. There is no pending vote here: the caller waits, or uses Tasks once the binding has them.
  /** Runs `fn` until it settles or `deadlineMs` passes; `signal` withdraws every open ask (a cancelled request or task). */
  async function untilDeadline<T>(deadlineMs: number, signal: AbortSignal | undefined, fn: (ctl: AbortController) => Promise<T>): Promise<{ value: T; expired: boolean }> {
    const ctl = new AbortController();
    let expired = false;
    const timer = setLongTimeout(() => { expired = true; ctl.abort("deadline"); }, deadlineMs - now());
    const onAbort = () => ctl.abort("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const value = await fn(ctl);
      if (signal?.aborted) throw new HatpError("INVALID_STATE", "the ask was withdrawn by the requester");
      return { value, expired };
    } finally {
      timer.clear();
      signal?.removeEventListener("abort", onAbort);
    }
  }

  // Questions (spec/hatp-asks.md): the same routing as approvals, but a human may decline, which hands the
  // question to the next eligible human, and the answer is checked against the question before it is signed.
  async function askQuestion(req: AskQuestionRequest, ctx: AskContext = {}): Promise<AskQuestionResult> {
    const q = req?.question;
    const problem = questionProblem(q);
    if (problem) throw new HatpError("PLAN_INVALID", problem);
    if (typeof req.address !== "string") throw new HatpError("PLAN_INVALID", "address required");
    const decideByMs = Date.parse(req.decideBy);
    if (!Number.isFinite(decideByMs)) throw new HatpError("PLAN_INVALID", "decideBy must be a timestamp");
    if (questionDigest(q) !== req.questionDigest) throw new HatpError("ACTION_MISMATCH", "questionDigest does not match question");
    if (!opts.channel.deliverQuestion) throw new HatpError("NOT_SUPPORTED", "this gateway's channel cannot deliver questions");
    if (decideByMs <= now()) throw new HatpError("DEADLINE_EXCEEDED", "decideBy has passed");

    const required = parseHumanAddress(req.address).quorum?.required ?? 1;
    const exclude = ctx.principal ? [ctx.principal] : [];
    const result = opts.directory.evaluate({ address: req.address, requirement: req.requirement && { action: req.requirement.action }, exclude, deadline: req.decideBy, assurance: req.assurance, now: now() });
    if (result.shortfall) throw new HatpError(result.shortfall.code, result.shortfall.message);

    const deliverQuestion = opts.channel.deliverQuestion.bind(opts.channel);
    const declined: string[] = [];
    const { value: decided, expired } = await untilDeadline(decideByMs, ctx.signal, (ctl) =>
      askUntilDecided<Answer>({
        candidates: result.candidates.map((c) => c.id), required, onReject: "escalate", declined, ctl, asked: new Set(), root: req.address.split("?")[0], assurance: req.assurance,
        open: (human, card, { slot, routedVia, nonce: askNonce }) => {
          const ask: QuestionAsk = {
            askId: `${req.questionDigest}:${slot}:${routedVia.length}`, question: q, questionDigest: req.questionDigest, decideBy: req.decideBy,
            agentProvidedText: req.purpose, routedVia, nonce: askNonce, audience: req.audience, assurance: req.assurance ?? "gateway-attested",
          };
          return {
            askId: ask.askId,
            subject: { kind: "question", questionDigest: req.questionDigest },
            challenge: (r) => answerChallenge({ questionDigest: req.questionDigest, answer: r.answer!, responder: human, nonce: askNonce, audience: req.audience }),
            accept: (r) => answerProblem(q, r.answer),
            deliver: async (signal) => {
              const h = await deliverQuestion(ask, card, signal);
              return { decision: h.status === "answered" ? "approve" : "reject", answer: h.answer, method: h.method, webauthn: h.webauthn };
            },
            sign: (r, reasons, assurance) => {
              const decidedAt = new Date(now()).toISOString();
              return signObject<Answer>(
                {
                  type: "hatp.answer", questionDigest: req.questionDigest, answer: r.answer!, answerDigest: answerDigest(r.answer!), responder: human, routedVia,
                  routingReason: reasons.length ? reasons.join("; ") : undefined,
                  authentication: { method: r.webauthn ? "webauthn" : r.method, at: decidedAt, assurance, webauthn: r.webauthn },
                  audience: req.audience, nonce: askNonce, decidedAt, issuer: opts.id,
                },
                opts.signer,
              );
            },
          };
        },
      }),
    );
    const { approvals: answers } = decided;
    if (answers.length >= required) return { status: "answered", answers, declinedBy: declined };
    if (expired) throw new HatpError("DEADLINE_EXCEEDED", `${answers.length}/${required} answers by decideBy`);
    if (declined.length) return { status: "declined", answers, declinedBy: declined };
    throw new HatpError("QUORUM_UNREACHABLE", `every eligible human was asked; ${answers.length}/${required} answered`);
  }

  async function askApprove(req: AskApproveRequest, ctx: AskContext = {}): Promise<AskApproveResult> {
    const a = req?.action;
    if (!a || a.type !== "mcp.tools/call" || typeof a.server !== "string" || typeof a.tool !== "string" || !a.arguments || typeof a.arguments !== "object" || Array.isArray(a.arguments)) {
      throw new HatpError("PLAN_INVALID", "action must be an mcp.tools/call with server, tool and arguments");
    }
    if (typeof req.address !== "string" || typeof req.requirement?.action !== "string") throw new HatpError("PLAN_INVALID", "address and requirement.action required");
    const decideByMs = Date.parse(req.decideBy);
    if (!Number.isFinite(decideByMs)) throw new HatpError("PLAN_INVALID", "decideBy must be a timestamp");
    if (actionDigest(a) !== req.actionDigest) throw new HatpError("ACTION_MISMATCH", "actionDigest does not match action");
    if (!opts.channel.deliverAction) throw new HatpError("NOT_SUPPORTED", "this gateway's channel cannot deliver action asks");
    if (decideByMs <= now()) throw new HatpError("DEADLINE_EXCEEDED", "decideBy has passed");

    // Authority is checked against the amount in the action, never one the agent states lower (SEP §6).
    const amount = actionAmount(a, req.requirement);
    const required = parseHumanAddress(req.address).quorum?.required ?? 1;
    const exclude = ctx.principal ? [ctx.principal] : [];
    const result = opts.directory.evaluate({ address: req.address, requirement: { action: req.requirement.action, amount }, amounts: amount ? [amount] : [], exclude, deadline: req.decideBy, assurance: req.assurance, now: now() });
    if (result.shortfall) throw new HatpError(result.shortfall.code, result.shortfall.message);

    const ttlMs = (opts.actionApprovalTtlSeconds ?? 600) * 1000;
    const deliverAction = opts.channel.deliverAction.bind(opts.channel);
    const { value: decided, expired } = await untilDeadline(decideByMs, ctx.signal, (ctl) =>
      askUntilDecided<ActionApproval>({
        candidates: result.candidates.map((c) => c.id), required, ctl, asked: new Set(), root: req.address.split("?")[0], assurance: req.assurance,
        open: (human, card, { slot, routedVia, nonce: askNonce, slaMs }) => {
          // The latest this human can decide is the end of their SLA, or decideBy; the approval lasts ttl beyond that.
          const expiresAt = new Date(Math.min(now() + slaMs, decideByMs) + ttlMs).toISOString();
          const challenge = (decision: "approve" | "reject") => actionChallenge({ actionDigest: req.actionDigest, decision, approver: human, audience: a.server, nonce: askNonce, expiresAt });
          const ask: ActionAsk = {
            askId: `${req.actionDigest}:${slot}:${routedVia.length}`, action: a, actionDigest: req.actionDigest, audience: a.server,
            requirement: req.requirement, amount, decideBy: req.decideBy, agentProvidedText: req.purpose, routedVia,
            nonce: askNonce, expiresAt, challenges: { approve: challenge("approve"), reject: challenge("reject") }, assurance: req.assurance ?? "gateway-attested",
          };
          return {
            askId: ask.askId,
            subject: { kind: "action", actionDigest: req.actionDigest, audience: a.server },
            challenge: (r) => challenge(r.decision),
            deliver: (signal) => deliverAction(ask, card, signal),
            sign: (r, reasons, assurance) => {
              const decidedAt = new Date(now()).toISOString();
              return signObject<ActionApproval>(
                {
                  type: "hatp.approval", actionDigest: req.actionDigest, decision: r.decision, approver: human, routedVia,
                  routingReason: reasons.length ? reasons.join("; ") : undefined,
                  authentication: { method: r.webauthn ? "webauthn" : r.method, at: decidedAt, assurance, webauthn: r.webauthn },
                  audience: a.server, nonce: askNonce, decidedAt, expiresAt, issuer: opts.id,
                },
                opts.signer,
              );
            },
          };
        },
      }),
    );
    const { approvals, rejected } = decided;
    // A rejection returns only the signed rejections: an approval from another member of a failed
    // quorum must not be usable on its own against a tool that asks for fewer approvers.
    if (rejected > 0) return { decision: "reject", approvals: approvals.filter((x) => x.decision === "reject") };
    if (approvals.length >= required) return { decision: "approve", approvals };
    if (expired) throw new HatpError("DEADLINE_EXCEEDED", `${approvals.length}/${required} approvals by decideBy`);
    throw new HatpError("QUORUM_UNREACHABLE", `every eligible human was asked; ${approvals.length}/${required} approved`);
  }

  return {
    id: opts.id,
    askApprove,
    askQuestion,

    recordLate(askId, d) {
      const w = withdrawn.get(askId);
      if (!w || w.at + lateWindowMs < now()) throw new HatpError("TXN_UNKNOWN", `no withdrawn ask ${askId}`);
      const answered = "status" in d ? d.status === "answered" : undefined;
      const decision: LateDecision["decision"] = "status" in d ? d.status : d.decision;
      const answer = "status" in d ? d.answer : undefined;
      const record = signObject<LateDecision>(
        {
          type: "hatp.late-decision", askId, subject: w.subject, human: w.human, decision,
          answerDigest: answered && answer ? answerDigest(answer) : undefined, method: d.method,
          withdrawnAt: new Date(w.at).toISOString(), withdrawnBecause: w.because, receivedAt: new Date(now()).toISOString(),
          counted: false, issuer: opts.id,
        },
        opts.signer,
      );
      late.push(record);
      persist({ kind: "late", record });
      log(`late: ${w.human} ${decision} on ${askId}, ${w.because}; recorded, not counted`);
      opts.onLateDecision?.(record);
      for (const l of lateListeners) {
        try { l(record); } catch { /* one listener's failure doesn't stop the others */ }
      }
      return record;
    },

    recover(items) {
      const result: GatewayRecovery = { votes: [], reasked: [], withdrawn: 0, late: 0 };
      const pending = new Map<string, { req: PrepareRequest; until: number; caller?: string }>();
      const votes = new Map<string, { vote: Vote; until: number }>();
      const ended = new Set<string>();
      for (const item of items) {
        if (item.kind === "pending") pending.set(item.key, item);
        else if (item.kind === "vote") votes.set(item.key, item);
        else if (item.kind === "ended") ended.add(item.key);
        else if (item.kind === "withdrawn") {
          if (item.at + lateWindowMs < now()) continue;
          withdrawn.set(item.askId, { subject: item.subject, human: item.human, at: item.at, because: item.because });
          result.withdrawn++;
        } else if (item.kind === "late") {
          late.push(item.record);
          result.late++;
        }
      }
      for (const [key, p] of pending) {
        if (ended.has(key) || p.until < now()) continue; // the transaction ended, or the vote can't matter any more
        const v = votes.get(key);
        if (v) {
          deferred.set(key, { vote: v.vote, settled: Promise.resolve(v.vote), until: v.until });
          result.votes.push(key);
          continue;
        }
        // The asks died with the old process: ask again, under the same signed deadline.
        const entry: Deferred = { settled: decideVote(p.req, { caller: p.caller }), until: p.until };
        deferred.set(key, entry);
        settleLogged(key, entry);
        result.reasked.push(key);
        log(`recovered ${key}: asking again`);
      }
      return result;
    },

    lateDecisions(filter = {}) {
      return late.filter(({ subject: s }) =>
        (filter.txnId === undefined || (s.kind === "vote" && s.txnId === filter.txnId)) &&
        (filter.actionDigest === undefined || (s.kind === "action" && s.actionDigest === filter.actionDigest)) &&
        (filter.questionDigest === undefined || (s.kind === "question" && s.questionDigest === filter.questionDigest)));
    },

    onLate(listener) {
      lateListeners.add(listener);
      return () => { lateListeners.delete(listener); };
    },

    inspect() {
      return { inflight: [...inflight.keys()], cutoffs: [...cutoffs.keys()] };
    },

    async prepare(req: PrepareRequest, from: RequestContext = {}): Promise<Vote> {
      const key = `${req.txnId}/${req.branchId}`;
      const known = deferred.get(key);
      if (known) return known.vote ?? pendingVote(req); // a repeated prepare asks nobody twice
      if (!opts.pending) return decideVote(req, from);
      const group = req.plan.approvals?.find((g) => `approval:${g.groupId}` === req.branchId);
      const entry: Deferred = { settled: decideVote(req, from), until: group ? Date.parse(group.decideBy) : now() };
      entry.settled.then((v) => { entry.vote = v; }, () => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      const early = await Promise.race([entry.settled, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), opts.pending!.afterMs ?? 0); })]);
      clearTimeout(timer);
      if (early) return early;
      deferred.set(key, entry);
      persist({ kind: "pending", key, req, until: entry.until, ...(from.caller !== undefined ? { caller: from.caller } : {}) });
      settleLogged(key, entry);
      log(`no decision yet for ${key}: voting pending`);
      return pendingVote(req);
    },

    async status(req: StatusRequest): Promise<Vote> {
      const entry = deferred.get(`${req.txnId}/${req.branchId}`);
      if (!entry) throw new HatpError("TXN_UNKNOWN", `no pending vote for ${req.txnId}/${req.branchId}`);
      return entry.vote ?? pendingVote(req);
    },

    async estimate(req: PrepareRequest): Promise<Estimate> {
      if (planDigest(req.plan) !== req.planDigest) throw new HatpError("PLAN_MISMATCH", "plan digest does not match plan");
      const { group, candidates, failure } = resolveGroup(req);
      if (failure) throw new HatpError(failure.code, failure.message);
      const worst = (escalationWorstCase(opts.directory, candidates, group.quorum.required) * msPerSecond) / 1000;
      const worstCaseSeconds = Math.max(0, Math.min(worst, (Date.parse(group.decideBy) - now()) / 1000));
      return { worstCaseSeconds, receipt: receipt("estimate", req, "estimated", { worstCaseSeconds }) };
    },

    async tighten(req: TightenRequest): Promise<{ decideBy: string; receipt: Receipt }> {
      if (planDigest(req.plan) !== req.planDigest) throw new HatpError("PLAN_MISMATCH", "plan digest does not match plan");
      const group = req.plan.approvals?.find((g) => `approval:${g.groupId}` === req.branchId);
      if (!group) throw new HatpError("TXN_UNKNOWN", `no approval group for ${req.branchId}`);
      // A coordinator may only shorten what the humans' plan digest already bounds, never extend it.
      if (Date.parse(req.decideBy) > Date.parse(group.decideBy)) throw new HatpError("INVALID_STATE", "tighten may not extend the signed decideBy");
      for (const [k, c] of cutoffs) if (c.until < now()) cutoffs.delete(k);
      const key = `${req.txnId}/${req.branchId}`;
      const cutoff = Math.min(Date.parse(req.decideBy), cutoffs.get(key)?.at ?? Infinity);
      cutoffs.set(key, { at: cutoff, until: Date.parse(group.decideBy) });
      inflight.get(key)?.reschedule();
      const decideBy = new Date(cutoff).toISOString();
      log(`deadline for ${req.branchId} tightened to ${decideBy}`);
      return { decideBy, receipt: receipt("tighten", req, "tightened", { decideBy }) };
    },

    async commit(req: PhaseRequest): Promise<CommitResult> {
      forget(`${req.txnId}/${req.branchId}`);
      opts.channel.notify?.({ txnId: req.txnId, groupId: req.branchId.replace(/^approval:/, ""), outcome: "committed" });
      return { receipt: receipt("commit", req, "notified") };
    },

    async abort(req: PhaseRequest): Promise<{ receipt: Receipt }> {
      forget(`${req.txnId}/${req.branchId}`);
      inflight.get(`${req.txnId}/${req.branchId}`)?.ctl.abort("transaction-ended"); // withdraw any open asks
      opts.channel.notify?.({ txnId: req.txnId, groupId: req.branchId.replace(/^approval:/, ""), outcome: "aborted" });
      return { receipt: receipt("abort", req, "withdrawn") };
    },
  };
}
