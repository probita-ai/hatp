// Behaviour checks (spec/conformance.md, #64): what an implementation can run against its own participant or
// journal server. Each case sends real requests and reports what came back; nothing is mocked. A journal server
// whose undo passes is listed in `exercised`, ready for an autonomy policy's `exercisedUndo` (J§7).
import { planDigest, signObject } from "./crypto.ts";
import type { KeyRing, Signer } from "./crypto.ts";
import { callDigest } from "./journal.ts";
import type { JournalServer } from "./journal.ts";
import { HatpError } from "./types.ts";
import type { Decision, Participant, Plan, Receipt } from "./types.ts";

export interface ConformanceCase {
  id: string;
  rule: string;
  /** `skipped` when the subject doesn't do what the case needs (an unversioned resource has no stale version). */
  result: "passed" | "failed" | "skipped";
  problem?: string;
}

export interface ConformanceReport {
  subject: string;
  cases: ConformanceCase[];
  ok: boolean;
  /** `<participant>#<operation>` whose undo worked here: what `AutonomyPolicy.exercisedUndo` may list. */
  exercised: string[];
}

/** The cases each check runs, in order. spec/conformance.md lists exactly these. */
export const PARTICIPANT_CASES = [
  ["P1", "a prepare whose plan doesn't match its digest is refused, holding nothing"],
  ["P2", "a prepare gets a vote with a receipt the participant signed for this plan"],
  ["P3", "the same prepare again gets the same vote"],
  ["P4", "a commit with a decision for another plan, or an abort decision, is refused"],
  ["P5", "a commit with the signed decision gets a committed receipt the participant signed"],
  ["P6", "the same commit again gets the same result, without the effect again"],
] as const;

export const JOURNAL_CASES = [
  ["J1", "a journaled call returns its undo information and a receipt the participant signed for exactly this call"],
  ["J2", "the same entry sent again gets the same result, without the effect again"],
  ["J3", "the same entry with other arguments is refused with PLAN_INVALID"],
  ["J4", "a compensation without ifVersion or force is refused with UNDO_VERSION_REQUIRED, changing nothing"],
  ["J5", "a compensation with a stale ifVersion is refused with UNDO_CONFLICT, changing nothing"],
  ["J6", "a compensation with the current version reverses the entry, with a signed receipt saying what it did"],
  ["J7", "the same compensation again answers the same, without undoing anything else"],
] as const;

type Observe = () => unknown | Promise<unknown>;

const keyOwnedBy = (kid: string | undefined, issuer: string) => !!kid && kid.startsWith(`${issuer}#`);

class Cases {
  out: ConformanceCase[] = [];
  rules: readonly (readonly [string, string])[];
  constructor(rules: readonly (readonly [string, string])[]) {
    this.rules = rules;
  }
  async run(id: string, body: () => Promise<"skipped" | void>) {
    const rule = this.rules.find((r) => r[0] === id)![1];
    try {
      const r = await body();
      this.out.push({ id, rule, result: r === "skipped" ? "skipped" : "passed" });
    } catch (e) {
      this.out.push({ id, rule, result: "failed", problem: (e as Error)?.message ?? String(e) });
    }
  }
  failed(id: string) {
    return this.out.find((c) => c.id === id)?.result === "failed";
  }
}

const fail = (m: string): never => {
  throw new Error(m);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const codeOf = (e: unknown) => (e instanceof HatpError ? e.code : (e as { code?: string; data?: { hatpCode?: string } })?.data?.hatpCode ?? (e as { code?: string })?.code);
async function refusedWith(p: Promise<unknown>, code: string, what: string) {
  try {
    await p;
  } catch (e) {
    if (codeOf(e) === code) return;
    fail(`${what}: refused with ${String(codeOf(e) ?? (e as Error)?.message)}, not ${code}`);
  }
  fail(`${what}: accepted`);
}
function signedBy(r: Receipt | undefined, issuer: string, keyring: KeyRing, what: string) {
  if (!r) fail(`${what}: no receipt`);
  if (r!.issuer !== issuer) fail(`${what}: receipt issued by ${r!.issuer}, not ${issuer}`);
  if (!keyOwnedBy(r!.signature?.kid, issuer) || !keyring.verify(r!)) fail(`${what}: the receipt's signature does not verify with ${issuer}'s keys`);
}

/**
 * Runs P1–P6 against a v0.1 participant for one branch of `plan` (spec §7). The participant must trust
 * `coordinator`'s key for decision records. Each run needs a fresh `txnId`: the checks commit for real.
 */
export async function checkParticipant(p: Participant, c: { plan: Plan; branchId: string; coordinator: Signer; keyring: KeyRing; observe?: Observe; leaseSeconds?: number }): Promise<ConformanceReport> {
  const cases = new Cases(PARTICIPANT_CASES);
  const { plan, branchId } = c;
  const digest = planDigest(plan);
  const txnId = plan.txnId;
  const leaseSeconds = c.leaseSeconds ?? 60;
  const look = async () => (c.observe ? await c.observe() : undefined);
  const decision = (d: "commit" | "abort", planD = digest) =>
    signObject<Decision>({ type: "hatp.decision", txnId, planDigest: planD, decision: d, decidedAt: new Date().toISOString(), issuer: c.coordinator.id }, c.coordinator);
  let vote: Awaited<ReturnType<Participant["prepare"]>> | undefined;
  let committed: Awaited<ReturnType<Participant["commit"]>> | undefined;

  await cases.run("P1", async () => {
    const before = await look();
    const altered = structuredClone(plan);
    altered.purpose = `${plan.purpose ?? ""} (altered)`;
    let v;
    try {
      v = await p.prepare({ txnId, branchId, planDigest: digest, plan: altered, leaseSeconds });
    } catch (e) {
      if (codeOf(e) !== "PLAN_MISMATCH") fail(`refused with ${String(codeOf(e))}, not PLAN_MISMATCH`);
    }
    if (v && (v.vote !== "no" || v.reason?.code !== "PLAN_MISMATCH")) fail(`voted ${v.vote}${v.reason ? ` (${v.reason.code})` : ""}, not no with PLAN_MISMATCH`);
    if (!same(before, await look())) fail("something changed");
  });
  await cases.run("P2", async () => {
    vote = await p.prepare({ txnId, branchId, planDigest: digest, plan, leaseSeconds });
    if (vote.vote !== "yes") fail(`voted ${vote.vote}${vote.reason ? `: ${vote.reason.code} ${vote.reason.message}` : ""}; the checks need a branch it can do`);
    signedBy(vote.receipt, p.id, c.keyring, "the vote");
    if (vote.receipt.planDigest !== digest || vote.receipt.txnId !== txnId || vote.receipt.branchId !== branchId || vote.receipt.phase !== "prepare") fail("the vote's receipt is for another plan, branch or phase");
  });
  await cases.run("P3", async () => {
    if (!vote) return "skipped";
    const before = await look();
    const again = await p.prepare({ txnId, branchId, planDigest: digest, plan, leaseSeconds });
    if (again.vote !== vote.vote) fail(`voted ${again.vote} the second time, ${vote.vote} the first`);
    if (!same(before, await look())) fail("a second prepare changed something");
  });
  await cases.run("P4", async () => {
    if (vote?.vote !== "yes") return "skipped";
    const before = await look();
    await refusedWith(p.commit({ txnId, branchId, planDigest: digest, decisionRecord: decision("commit", "sha256:another-plan") }), "INVALID_STATE", "a decision for another plan");
    await refusedWith(p.commit({ txnId, branchId, planDigest: digest, decisionRecord: decision("abort") }), "INVALID_STATE", "an abort decision sent with commit");
    if (!same(before, await look())) fail("a refused commit changed something");
  });
  const commitReq = vote?.vote === "yes" ? { txnId, branchId, planDigest: digest, decisionRecord: decision("commit"), preconditions: vote.receipt.detail?.preconditions as never } : undefined;
  await cases.run("P5", async () => {
    if (!commitReq) return "skipped";
    committed = await p.commit(commitReq);
    signedBy(committed.receipt, p.id, c.keyring, "the commit");
    if (committed.receipt.phase !== "commit" || committed.receipt.outcome !== "committed" || committed.receipt.planDigest !== digest) fail(`commit receipt says ${committed.receipt.phase} ${committed.receipt.outcome}`);
  });
  await cases.run("P6", async () => {
    if (!commitReq || !committed) return "skipped";
    const before = await look();
    const again = await p.commit(commitReq);
    if (again.receipt.outcome !== committed.receipt.outcome || again.compensationToken !== committed.compensationToken) fail("the second commit answered differently");
    if (!same(before, await look())) fail("the second commit ran the effect again");
  });
  return { subject: p.id, cases: cases.out, ok: !cases.out.some((x) => x.result === "failed"), exercised: [] };
}

/**
 * Runs J1–J7 against a journal server for one `compensate` operation (J§5, J§10.4). `args` gives each run's
 * arguments; `observe` reads the state the call changes, so the checks can see an effect repeated or undone.
 * When J6 and J7 pass, the operation's undo is listed in `exercised`.
 */
export async function checkJournalServer(server: JournalServer, c: { tool: string; arguments: Record<string, unknown>; otherArguments?: Record<string, unknown>; keyring: KeyRing; recorder?: string; observe?: Observe; runId?: string }): Promise<ConformanceReport> {
  const cases = new Cases(JOURNAL_CASES);
  const runId = c.runId ?? `run_conformance_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const entryId = "e1";
  const journal = { runId, entryId, seq: 1, recorder: c.recorder ?? "mcp://conformance.invalid/recorder" };
  const digest = callDigest({ runId, entryId, tool: c.tool, arguments: c.arguments });
  const look = async () => (c.observe ? await c.observe() : undefined);
  const declared = server.undo?.[c.tool];
  let first: Awaited<ReturnType<JournalServer["call"]>>["journal"];
  let reversed: Receipt | undefined;
  const compensate = (x: { ifVersion?: string; force?: true }) =>
    server.compensate!({ txnId: runId, branchId: entryId, planDigest: "sha256:conformance-reversal-plan", compensationToken: first!.compensationToken!, ...x });

  await cases.run("J1", async () => {
    if (declared?.kind !== "compensate") fail(`${c.tool} is not declared compensate: the checks need an operation that can be undone`);
    if (!server.compensate) fail("the server offers no compensate");
    const { journal: j } = await server.call({ tool: c.tool, arguments: c.arguments, journal });
    first = j;
    if (!j) fail("no journal result: the call wasn't journaled");
    if (j!.entryId !== entryId) fail(`journal result for ${j!.entryId}, not ${entryId}`);
    if (j!.undo?.kind !== "compensate") fail(`undo ${j!.undo?.kind}, but the operation is declared compensate`);
    if (!j!.compensationToken || !j!.undo.undoBy) fail("compensate without a compensationToken or undoBy");
    if (!j!.effect?.summary) fail("no effect summary");
    signedBy(j!.receipt as unknown as Receipt, server.id, c.keyring, "the call");
    if (j!.receipt!.callDigest !== digest || j!.receipt!.txnId !== runId || j!.receipt!.branchId !== entryId) fail("the receipt is for another call");
  });
  const ran = !cases.failed("J1") && !!first;
  await cases.run("J2", async () => {
    if (!ran) return "skipped";
    const before = await look();
    const { journal: again } = await server.call({ tool: c.tool, arguments: c.arguments, journal });
    if (again?.compensationToken !== first!.compensationToken) fail("a different compensationToken the second time");
    if (!same(before, await look())) fail("the call ran again");
  });
  await cases.run("J3", async () => {
    if (!ran) return "skipped";
    const before = await look();
    const other = c.otherArguments ?? { ...c.arguments, conformanceProbe: "changed" };
    await refusedWith(server.call({ tool: c.tool, arguments: other, journal }), "PLAN_INVALID", "the same entry with other arguments");
    if (!same(before, await look())) fail("something changed");
  });
  await cases.run("J4", async () => {
    if (!ran) return "skipped";
    const before = await look();
    await refusedWith(compensate({}), "UNDO_VERSION_REQUIRED", "a compensation with neither ifVersion nor force");
    if (!same(before, await look())) fail("something changed");
  });
  const version = first?.effect?.version;
  await cases.run("J5", async () => {
    if (!ran || !version) return "skipped";
    const before = await look();
    await refusedWith(compensate({ ifVersion: `${version}-stale` }), "UNDO_CONFLICT", "a compensation with a stale ifVersion");
    if (!same(before, await look())) fail("something changed");
  });
  await cases.run("J6", async () => {
    if (!ran) return "skipped";
    const before = await look();
    const { receipt } = await compensate(version ? { ifVersion: version } : { force: true });
    reversed = receipt;
    signedBy(receipt, server.id, c.keyring, "the compensation");
    if (receipt.phase !== "compensate" || receipt.txnId !== runId || receipt.branchId !== entryId) fail(`receipt says ${receipt.phase} for ${receipt.txnId}/${receipt.branchId}`);
    const effect = receipt.detail?.effect as { summary?: string; versionBefore?: string } | undefined;
    if (!effect?.summary) fail("no detail.effect saying what the reversal did");
    if (version && effect!.versionBefore !== version) fail(`versionBefore ${String(effect!.versionBefore)}, not ${version}`);
    if (c.observe && same(before, await look())) fail("nothing changed");
  });
  await cases.run("J7", async () => {
    if (!reversed) return "skipped";
    const before = await look();
    const { receipt } = await compensate(version ? { ifVersion: version } : { force: true });
    if (receipt.outcome !== reversed.outcome) fail(`outcome ${receipt.outcome} the second time, ${reversed.outcome} the first`);
    if (!same(before, await look())) fail("the second compensation changed something");
  });
  const ok = !cases.out.some((x) => x.result === "failed");
  const exercised = ["J6", "J7"].every((id) => cases.out.find((x) => x.id === id)?.result === "passed") ? [`${server.id}#${c.tool}`] : [];
  return { subject: server.id, cases: cases.out, ok, exercised };
}
