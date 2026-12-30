// Trust across organisations (spec §4.6, #50): who a request is from is settled by a signature and the caller's own
// domain, and what they may do here by this organisation's list. Everything else is refused before it is looked at.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSigner, createTrustGuard, HatpError, planDigest, rotateSigner, signObject, signRequest, validateDiscovery } from "../src/index.ts";
import type { CallerProof, Decision, OrgDiscovery, Plan, Signer, TrustGuardOptions } from "../src/index.ts";
import { tripPlan } from "./fixtures.ts";

const SELF = "mcp://gateway.acme.com/hatp";
const issuerOf = (org: string) => { const s = createSigner(`https://directory.${org}`); return { id: s.id, keys: [s.publicJwk] }; };
const code = (c: string, m?: RegExp) => (e: unknown) => e instanceof HatpError && e.code === c && (!m || m.test(e.message));
const untrusted = (m?: RegExp) => code("CALLER_UNTRUSTED", m);

function setup(o: Partial<TrustGuardOptions> = {}) {
  const travel = createSigner("agent://travel.example/coordinator");
  const backup = createSigner("agent://travel.example/backup");
  const rival = createSigner("agent://rival.example/coordinator");
  const docs: Record<string, OrgDiscovery> = {
    "travel.example": { hatp: "0.1", org: "travel.example", issuers: [issuerOf("travel.example")], agents: [
      { id: travel.id, roles: ["coordinator"], keys: [travel.publicJwk] }, { id: backup.id, roles: ["coordinator"], keys: [backup.publicJwk] },
      { id: "agent://travel.example/helper", keys: [createSigner("agent://travel.example/helper").publicJwk] },
    ] },
    "rival.example": { hatp: "0.1", org: "rival.example", issuers: [issuerOf("rival.example")], agents: [{ id: rival.id, roles: ["coordinator"], keys: [rival.publicJwk] }] },
  };
  const fetched: string[] = [];
  const clock = { t: Date.now() };
  const guard = createTrustGuard({ self: SELF, partners: { "travel.example": {}, "rival.example": {} }, discover: async (org) => { fetched.push(org); return structuredClone(docs[org]); }, now: () => clock.t, ...o });
  const send = (signer: Signer, method: string, params: Record<string, unknown>, change: (p: CallerProof) => unknown = (p) => p) =>
    guard.admit(method, params, change(signRequest(signer, { method, params, audience: SELF, now: clock.t })));
  const prepare = (plan: Plan) => ({ txnId: plan.txnId, branchId: "approval:finance", planDigest: planDigest(plan), plan, leaseSeconds: 60 });
  const decision = (signer: Signer, plan: Plan, d: "commit" | "abort" = "commit") => ({
    txnId: plan.txnId, branchId: "approval:finance", planDigest: planDigest(plan),
    decisionRecord: signObject<Decision>({ type: "hatp.decision", txnId: plan.txnId, planDigest: planDigest(plan), decision: d, decidedAt: new Date(clock.t).toISOString(), issuer: signer.id }, signer),
  });
  return { travel, backup, rival, docs, fetched, clock, guard, send, prepare, decision };
}

test("a coordinator its organisation vouches for is admitted, as who it proved to be", async () => {
  const w = setup();
  assert.deepEqual(await w.send(w.travel, "hatp/txn/prepare", w.prepare(tripPlan())), { caller: w.travel.id, org: "travel.example" });
  await w.send(w.travel, "hatp/txn/prepare", w.prepare(tripPlan()));
  assert.deepEqual(w.fetched, ["travel.example"], "the document is cached");
});

test("a proof is for one request, one server, one moment, one use", async () => {
  const w = setup();
  const params = w.prepare(tripPlan());
  const proof = signRequest(w.travel, { method: "hatp/txn/prepare", params, audience: SELF });
  await assert.rejects(w.guard.admit("hatp/txn/prepare", params, undefined), untrusted(/no caller proof/));
  await assert.rejects(w.guard.admit("hatp/txn/commit", params, proof), untrusted(/another request/));
  await assert.rejects(w.guard.admit("hatp/txn/prepare", { ...params, leaseSeconds: 9999 }, proof), untrusted(/another request/));
  await assert.rejects(w.guard.admit("hatp/txn/prepare", params, signRequest(w.travel, { method: "hatp/txn/prepare", params, audience: "mcp://other.example/hatp" })), untrusted(/another request/));
  await assert.rejects(w.guard.admit("hatp/txn/prepare", params, { ...proof, caller: w.backup.id }), untrusted(/not signed with a key of/));
  await assert.rejects(w.guard.admit("hatp/txn/prepare", params, { ...proof, expiresAt: new Date(Date.now() + 200_000).toISOString() }), untrusted(/does not verify/));
  await assert.rejects(w.guard.admit("hatp/txn/prepare", params, signRequest(w.travel, { method: "hatp/txn/prepare", params, audience: SELF, ttlSeconds: 86_400 })), untrusted(/expired, or is dated/));
  await w.guard.admit("hatp/txn/prepare", params, proof);
  await assert.rejects(w.guard.admit("hatp/txn/prepare", params, proof), untrusted(/already used/));
  w.clock.t += 600_000;
  await assert.rejects(w.guard.admit("hatp/txn/prepare", params, proof), untrusted(/expired/));
});

test("an organisation nobody listed is refused without being looked up", async () => {
  const w = setup();
  await assert.rejects(w.send(createSigner("agent://evil.example/bot"), "hatp/txn/prepare", w.prepare(tripPlan())), untrusted(/not an organisation this server deals with/));
  await assert.rejects(w.send(createSigner("mcp://travel.example/x"), "hatp/txn/prepare", w.prepare(tripPlan())), untrusted(/not an agent address/));
  assert.deepEqual(w.fetched, []);
});

test("the domain decides which keys and roles are its agents'", async () => {
  const w = setup();
  await assert.rejects(w.send(createSigner(w.travel.id), "hatp/txn/prepare", w.prepare(tripPlan())), untrusted(/does not verify/), "same kid, another key");
  await assert.rejects(w.send(createSigner("agent://travel.example/unknown"), "hatp/txn/prepare", w.prepare(tripPlan())), untrusted(/does not vouch for/));
  const helper = createSigner("agent://travel.example/helper");
  w.docs["travel.example"].agents![2].keys = [helper.publicJwk];
  const fresh = setup({ discover: async () => w.docs["travel.example"] });
  await assert.rejects(fresh.send(helper, "hatp/txn/prepare", w.prepare(tripPlan())), untrusted(/does not list .* as a coordinator/));
  await fresh.send(helper, "hatp/call/invite", { to: "x" }); // a listed agent may still call
  const only = setup({ partners: { "travel.example": { agents: ["agent://travel.example/backup"] } } });
  await assert.rejects(only.send(only.travel, "hatp/txn/prepare", w.prepare(tripPlan())), untrusted(/not one of/));
});

test("a document that can't be fetched refuses, and isn't remembered as a failure", async () => {
  const w = setup();
  let up = false;
  const g = setup({ discover: async () => { if (!up) throw new Error("ECONNREFUSED"); return w.docs["travel.example"]; } });
  await assert.rejects(g.send(w.travel, "hatp/txn/prepare", w.prepare(tripPlan())), untrusted(/could not get/));
  up = true;
  await g.send(w.travel, "hatp/txn/prepare", w.prepare(tripPlan()));
});

test("keys rotate: a new kid is looked up again, a revoked key stops working when the cache runs out", async () => {
  const w = setup();
  await w.send(w.travel, "hatp/txn/prepare", w.prepare(tripPlan()));
  const { signer: next, retired } = rotateSigner(w.travel, { at: w.clock.t });
  w.docs["travel.example"].agents![0].keys = [retired, next.publicJwk];
  w.clock.t += 11_000;
  await w.send(next, "hatp/txn/prepare", w.prepare(tripPlan()));
  w.docs["travel.example"].agents![0].keys = [{ ...next.publicJwk, revokedAt: new Date(w.clock.t).toISOString() }];
  w.clock.t += 301_000;
  await assert.rejects(w.send(next, "hatp/txn/prepare", w.prepare(tripPlan())), untrusted());
});

test("a transaction belongs to the organisation that opened it; its other coordinators may take over", async () => {
  const w = setup();
  const plan = tripPlan();
  await w.send(w.travel, "hatp/txn/prepare", w.prepare(plan));
  const poll = { txnId: plan.txnId, branchId: "approval:finance", planDigest: planDigest(plan) };
  await assert.rejects(w.send(w.rival, "hatp/txn/status", poll), untrusted(/not rival.example's transaction/));
  await assert.rejects(w.send(w.rival, "hatp/txn/prepare", w.prepare(plan)), untrusted(/not rival.example's/));
  await assert.rejects(w.send(w.rival, "hatp/txn/commit", w.decision(w.rival, plan)), untrusted(/not rival.example's/));
  await assert.rejects(w.send(w.travel, "hatp/txn/commit", w.decision(w.rival, plan)), untrusted(/the decision is rival.example's/));
  await assert.rejects(w.send(w.travel, "hatp/txn/commit", w.decision(createSigner(w.travel.id), plan)), untrusted(/does not verify/));
  await assert.rejects(w.send(w.travel, "hatp/txn/commit", { ...w.decision(w.travel, plan), planDigest: "sha256:other" }), code("INVALID_STATE"));
  await w.send(w.backup, "hatp/txn/commit", w.decision(w.travel, plan)); // a replacement presents the logged decision (§6.1)
});

test("a transaction the guard doesn't know is refused, never adopted", async () => {
  const w = setup();
  const plan = tripPlan();
  await assert.rejects(w.send(w.travel, "hatp/txn/commit", w.decision(w.travel, plan)), untrusted(/no transaction/));
  await assert.rejects(w.send(w.travel, "hatp/txn/abort", w.decision(w.travel, plan, "abort")), code("TXN_UNKNOWN"));
});

test("a partner's limits: actions, and the most a plan allows, tolerance included, per currency", async () => {
  const w = setup({ partners: { "travel.example": { actions: ["approve.spend"], maxAmounts: [{ value: 1000, currency: "USD" }] } } });
  await w.send(w.travel, "hatp/txn/prepare", w.prepare(tripPlan())); // exactly 1000
  await assert.rejects(w.send(w.travel, "hatp/txn/prepare", w.prepare(tripPlan({ tolerance: { amountPercent: 2 } }))), code("AUTHORITY_INSUFFICIENT", /at most 1000 USD.*1020/));
  await assert.rejects(w.send(w.travel, "hatp/txn/prepare", w.prepare(tripPlan({}, { requirement: { action: "approve.hire" } }))), code("AUTHORITY_INSUFFICIENT", /approve.hire/));
  const euros = tripPlan();
  euros.branches[0].amount = { value: 1, currency: "EUR" };
  await assert.rejects(w.send(w.travel, "hatp/txn/prepare", w.prepare(euros)), code("AUTHORITY_INSUFFICIENT", /0 EUR/));
  // A whole plan, submitted to a coordinator or out of a call, has the same limits, and needs the initiator role.
  const bot = createSigner("agent://travel.example/bot");
  const agents = [{ id: bot.id, roles: ["initiator" as const], keys: [bot.publicJwk] }, ...w.docs["travel.example"].agents!];
  const s = setup({ partners: { "travel.example": { actions: ["approve.spend"], maxAmounts: [{ value: 1000, currency: "USD" }] } }, discover: async () => ({ ...w.docs["travel.example"], agents }) });
  for (const method of ["hatp/txn/begin", "hatp/call/upgrade"]) {
    await s.send(bot, method, { plan: tripPlan() });
    await assert.rejects(s.send(w.travel, method, { plan: tripPlan() }), untrusted(/as an initiator/));
    await assert.rejects(s.send(bot, method, { plan: tripPlan({ tolerance: { amountPercent: 2 } }) }), code("AUTHORITY_INSUFFICIENT", /USD/));
    await assert.rejects(s.send(bot, method, { plan: tripPlan({}, { requirement: { action: "approve.hire" } }) }), code("AUTHORITY_INSUFFICIENT", /approve.hire/));
  }
  const negative = tripPlan();
  negative.branches[0].amount = { value: -5000, currency: "USD" };
  await assert.rejects(w.send(w.travel, "hatp/txn/prepare", w.prepare(negative)), code("PLAN_INVALID"));
  const other = tripPlan();
  await assert.rejects(w.send(w.travel, "hatp/txn/prepare", { ...w.prepare(other), txnId: "txn_other" }), code("PLAN_MISMATCH"));
});

test("a discovery document vouches only for its own organisation's agents and keys", () => {
  const w = setup();
  const doc = w.docs["travel.example"];
  assert.deepEqual(validateDiscovery(doc, "travel.example"), doc);
  const bad = (change: (d: OrgDiscovery) => void, m: RegExp) => { const d = structuredClone(doc); change(d); assert.throws(() => validateDiscovery(d, "travel.example"), code("PLAN_INVALID", m)); };
  bad((d) => { d.agents![0].id = "agent://rival.example/coordinator"; }, /not one of travel.example's/);
  bad((d) => { d.agents![0].id = "agent://travel.example.evil.com/x"; }, /not one of/);
  bad((d) => { d.agents![0].keys = [w.rival.publicJwk]; }, /own namespace/);
  bad((d) => { d.agents![0].roles = ["admin" as "coordinator"]; }, /roles are/);
  bad((d) => { d.gateway = { participant: SELF, a2a: "http://gateway.acme.com/card" }; }, /https/);
  bad((d) => { d.gateway = { participant: SELF, keys: [w.rival.publicJwk] }; }, /own namespace/);
});
