// The conformance suite (spec/conformance.md, #64): the reference implementation against the committed vectors,
// and the behaviour checks against participants and journal servers that keep the rules, and ones that don't.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  actionDigest, callDigest, canonicalize, checkJournalServer, checkParticipant, createSigner, executeReceipt, hashObject, HatpError,
  JOURNAL_CASES, KeyRing, PARTICIPANT_CASES, planDigest, runHeaderDigest, sealDigest, signObject, toolDigest, verifyObject, verifyRecord,
  verifyRunRecord, withoutDisclosures,
} from "../src/index.ts";
import type { Action, Disclosure, Disclosures, JournalServer, Participant, Plan, Receipt, RunHeader, RunRecord, Signature, TransactionRecord } from "../src/index.ts";
import type { Vectors } from "./conformance-vectors.ts";
import { buildWorld, tripPlan } from "./fixtures.ts";

const vectors = JSON.parse(readFileSync(new URL("../../spec/conformance/vectors.json", import.meta.url), "utf8")) as Vectors;
const spec = readFileSync(new URL("../../spec/conformance.md", import.meta.url), "utf8");

test("vectors: canonical JSON", () => {
  for (const v of vectors.canonical) assert.equal(canonicalize(v.input), v.canonical, v.name);
});

test("vectors: digests", () => {
  const digest = (k: Vectors["digests"][number]) => {
    const i = k.input as never;
    switch (k.kind) {
      case "plan": return planDigest(i as Plan);
      case "call": return callDigest(i);
      case "action": return actionDigest(i as Action);
      case "tool": return toolDigest(i);
      case "seal": return sealDigest(i as Disclosure);
      case "run-header": return runHeaderDigest(i as RunHeader);
      case "object": return hashObject(i);
    }
  };
  for (const v of vectors.digests) assert.equal(digest(v), v.digest, v.name);
});

test("vectors: signatures", () => {
  for (const v of vectors.signatures) assert.equal(verifyObject(withoutDisclosures(v.object as { signature?: Signature; disclosures?: Disclosures }), v.key), v.valid, `${v.name}: ${v.rule}`);
});

test("vectors: records, valid and planted, with the reference problems", () => {
  for (const v of vectors.records) {
    const keyring = new KeyRing().add(...v.keys);
    const got = v.kind === "transaction"
      ? verifyRecord(v.record as TransactionRecord, keyring)
      : verifyRunRecord(v.record as RunRecord, { recorderKeys: v.recorderKeys!, keyring, withheld: v.withheld });
    assert.deepEqual(got, { ok: v.valid, problems: v.problems }, `${v.name}: ${v.rule}`);
  }
});

test("spec/conformance.md lists exactly the vectors and the behaviour cases", () => {
  const rows = (prefix: string) => [...spec.matchAll(new RegExp(`^\\| (${prefix}\\d+) \\| (.+?) \\|`, "gm"))].map((m) => [m[1], m[2]]);
  assert.deepEqual(rows("P"), PARTICIPANT_CASES.map(([id, rule]) => [id, rule[0].toUpperCase() + rule.slice(1)]));
  assert.deepEqual(rows("J"), JOURNAL_CASES.map(([id, rule]) => [id, rule[0].toUpperCase() + rule.slice(1)]));
  const recordRows = [...rows("T"), ...rows("R")];
  assert.deepEqual(recordRows, vectors.records.map((r) => [r.name, r.rule[0].toUpperCase() + r.rule.slice(1)]));
  assert.deepEqual(rows("S"), vectors.signatures.map((s) => [s.name, s.rule[0].toUpperCase() + s.rule.slice(1)]));
});

// ---- behaviour: v0.1 participants ----

function participantWorld() {
  const coordinator = createSigner("agent://acme.com/conformance");
  const w = buildWorld();
  const plan = tripPlan();
  return { w, plan, coordinator, observe: () => [...w.effects] };
}

test("the reference participants pass P1–P6, for a hold, a compensate and a final step", async () => {
  for (const branchId of ["flight", "calendar", "charge"]) {
    const { w, plan, coordinator, observe } = participantWorld();
    const p = plan.branches.find((b) => b.branchId === branchId)!.participant;
    const subject = [w.airline, w.calendar, w.payments].find((x) => x.id === p)!;
    const report = await checkParticipant(subject, { plan, branchId, coordinator, keyring: w.keyring, observe });
    assert.deepEqual(report.cases.filter((c) => c.result !== "passed"), [], branchId);
    assert.equal(report.ok, true);
    assert.equal(w.effects.length, 1, `${branchId}: the effect happened once`);
  }
});

test("a participant that commits whatever it is sent, and commits again on a repeat, fails P4 and P6", async () => {
  const { w, plan, coordinator, observe } = participantWorld();
  const good = w.airline;
  let first: Awaited<ReturnType<Participant["commit"]>> | undefined;
  const sloppy: Participant = {
    ...good,
    async commit(req) {
      // Ignores the decision it was sent, and has no memory of having committed.
      const decisionRecord = signObject({ ...req.decisionRecord, decision: "commit" as const, planDigest: req.planDigest, signature: undefined }, coordinator);
      if (first) w.effects.push("airline:ticketed:again");
      first = await good.commit({ ...req, decisionRecord });
      return first;
    },
  };
  const report = await checkParticipant(sloppy, { plan, branchId: "flight", coordinator, keyring: w.keyring, observe });
  assert.deepEqual(report.cases.filter((c) => c.result === "failed").map((c) => c.id), ["P4", "P6"]);
  assert.match(report.cases.find((c) => c.id === "P4")!.problem!, /accepted/);
  assert.equal(report.ok, false);
});

// ---- behaviour: journal servers ----

/** A journal server for `charge`, written from J§5.2 and J§10.4, with switches that break one rule each. */
function journalServer(o: { repeats?: boolean; ignoresVersion?: boolean; forgetsUndo?: boolean } = {}) {
  const signer = createSigner("mcp://pay.acme.com/hatp");
  const world = { charged: 0, refunded: 0, version: 1 };
  const performed = new Map<string, { digest: string; answer: Awaited<ReturnType<JournalServer["call"]>> }>();
  const undone = new Map<string, Receipt>();
  const server: JournalServer = {
    id: signer.id,
    undo: { charge: { kind: "compensate", windowSeconds: 3600 } },
    async call({ tool, arguments: args, journal }) {
      const key = `${journal.runId}/${journal.entryId}`;
      const digest = callDigest({ runId: journal.runId, entryId: journal.entryId, tool, arguments: args });
      const had = performed.get(key);
      if (had && had.digest !== digest) throw new HatpError("PLAN_INVALID", "another call for this entry");
      if (had && !o.repeats) return had.answer;
      world.charged++;
      world.version++;
      const answer = { result: { ok: true }, journal: {
        entryId: journal.entryId, undo: { kind: "compensate" as const, undoBy: new Date(Date.now() + 3_600_000).toISOString() },
        compensationToken: `ctk_${journal.runId}_${journal.entryId}`,
        effect: { summary: `charged ${String(args.amount)}`, resource: "pay://charges/1", version: `v${world.version}` },
        receipt: executeReceipt(signer, { runId: journal.runId, entryId: journal.entryId, callDigest: digest }),
      } };
      if (!had) performed.set(key, { digest, answer });
      return answer;
    },
    async compensate(req) {
      const done = undone.get(req.compensationToken);
      if (done && !o.forgetsUndo) return { receipt: done };
      if (!req.ifVersion && !req.force && !o.ignoresVersion) throw new HatpError("UNDO_VERSION_REQUIRED", "ifVersion or force");
      if (req.ifVersion && req.ifVersion !== `v${world.version}` && !o.ignoresVersion) throw new HatpError("UNDO_CONFLICT", `at v${world.version}`);
      const versionBefore = `v${world.version}`;
      world.refunded++;
      world.version++;
      const receipt = signObject<Receipt>({ type: "hatp.receipt", txnId: req.txnId, branchId: req.branchId, planDigest: req.planDigest, phase: "compensate", outcome: "reversed", detail: { effect: { summary: "refunded", versionBefore, version: `v${world.version}`, sideEffects: [] } }, issuedAt: new Date().toISOString(), issuer: signer.id }, signer);
      undone.set(req.compensationToken, receipt);
      return { receipt };
    },
  };
  return { server, keyring: new KeyRing().add(signer.publicJwk), observe: () => ({ ...world }) };
}

test("a journal server that keeps the rules passes J1–J7, and its undo counts as exercised", async () => {
  const j = journalServer();
  const report = await checkJournalServer(j.server, { tool: "charge", arguments: { amount: 10 }, keyring: j.keyring, observe: j.observe });
  assert.deepEqual(report.cases.map((c) => [c.id, c.result]), JOURNAL_CASES.map(([id]) => [id, "passed"]));
  assert.deepEqual(report.exercised, ["mcp://pay.acme.com/hatp#charge"]);
  assert.deepEqual(j.observe(), { charged: 1, refunded: 1, version: 3 });
});

test("each broken rule fails its own case, and an undo that doesn't hold is not exercised", async () => {
  const failed = async (o: Parameters<typeof journalServer>[0]) => {
    const j = journalServer(o);
    const r = await checkJournalServer(j.server, { tool: "charge", arguments: { amount: 10 }, keyring: j.keyring, observe: j.observe });
    return { failed: r.cases.filter((c) => c.result === "failed").map((c) => c.id), exercised: r.exercised };
  };
  // Running the call twice moved the resource past the version the entry recorded, so its undo conflicts too.
  assert.deepEqual(await failed({ repeats: true }), { failed: ["J2", "J6"], exercised: [] });
  // It reversed the entry when J4 asked without a version, so by J6 there is nothing left to reverse.
  assert.deepEqual(await failed({ ignoresVersion: true }), { failed: ["J4", "J5", "J6"], exercised: [] });
  assert.deepEqual(await failed({ forgetsUndo: true }), { failed: ["J7"], exercised: [] });

  const j = journalServer();
  const wrongKeys = await checkJournalServer(j.server, { tool: "charge", arguments: { amount: 10 }, keyring: new KeyRing(), observe: j.observe });
  assert.match(wrongKeys.cases.find((c) => c.id === "J1")!.problem!, /does not verify/);
  assert.ok(wrongKeys.cases.slice(1).every((c) => c.result === "skipped"), "nothing else can be checked without a journaled call");
});
