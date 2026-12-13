// More than one final step (spec §5.3, #63): off by default, as in Narayana. A plan that sets allowMultipleFinal
// accepts that a later final step can fail after an earlier one took effect; a human approves it knowing which
// steps could end half done, and a half-done transaction is left for a human, never guessed at.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCoordinator, createSigner, HatpError, halfDoneRisk, MemoryLog, planDigest, verifyRecord } from "../src/index.ts";
import type { LogItem, Participant, Plan, TxnLog } from "../src/index.ts";
import { buildWorld, tripPlan } from "./fixtures.ts";

const confirm = { branchId: "confirm", participant: "mcp://email.acme.com/hatp", tier: "final" as const, operation: { tool: "send_confirmation", arguments: { to: "dana@acme.com" } } };
const twoFinals = (o: Partial<Plan> = {}) => {
  const p = tripPlan(o);
  p.branches.push(structuredClone(confirm));
  return p;
};
const invalid = (pattern: RegExp) => (e: unknown) => e instanceof HatpError && e.code === "PLAN_INVALID" && pattern.test(e.message);

test("two final steps are refused unless the plan accepts the risk, and then only with a human to accept it", async () => {
  const w = buildWorld();
  await assert.rejects(w.coordinator.run(twoFinals()), invalid(/at most one final-tier branch.*allowMultipleFinal/));
  await assert.rejects(w.coordinator.run(twoFinals({ allowMultipleFinal: true, approvals: [] })), invalid(/needs an approval group/));
  assert.deepEqual(w.effects, []);
});

test("accepted: the ask names the steps that could end half done, finals run in plan order, and the record says so", async () => {
  const w = buildWorld();
  const plan = twoFinals({ allowMultipleFinal: true });
  assert.deepEqual(halfDoneRisk(plan), [{ ifFails: "confirm", leavesDone: ["charge"] }]);
  const record = await w.coordinator.run(plan);
  assert.equal(record.state, "COMMITTED");
  assert.deepEqual(w.effects, ["calendar:created", "payments:charged", "email:sent", "airline:ticketed:14C", "hotel:booked"]);
  assert.deepEqual(w.voteAsks[0].summary.halfDone, [{ ifFails: { participant: "mcp://email.acme.com/hatp", tool: "send_confirmation" }, leavesDone: [{ participant: "mcp://payments.acme.com/hatp", tool: "charge_card" }] }]);
  assert.equal(record.plan.allowMultipleFinal, true, "the accepted risk is in the signed plan, and so in the record");
  assert.deepEqual(verifyRecord(record, w.keyring), { ok: true, problems: [] });

  // Dropping the flag from the record breaks it twice over: the digest, and the rule.
  const forged = structuredClone(record);
  delete forged.plan.allowMultipleFinal;
  const { problems } = verifyRecord(forged, w.keyring);
  assert.ok(problems.includes("plan digest mismatch"));
  assert.ok(problems.some((p) => /^plan: at most one final-tier branch/.test(p)));
});

test("a later final step fails after an earlier one took effect: half done, left as it stands for a human", async () => {
  const w = buildWorld({ emailFail: true });
  const record = await w.coordinator.run(twoFinals({ allowMultipleFinal: true }));
  assert.equal(record.state, "NEEDS_ATTENTION");
  assert.deepEqual(w.effects, ["calendar:created", "payments:charged"], "nothing compensated, no hold captured or released");
  assert.equal(record.branches.charge, "COMMITTED");
  assert.equal(record.branches.confirm, "FAILED");
  assert.equal(record.branches.calendar, "COMMITTED");
  const half = record.events.find((e) => e.type === "half-done");
  assert.deepEqual({ ...half?.data, message: undefined }, {
    failed: "confirm", done: ["charge"], notRun: [], message: undefined,
    options: [{ kind: "roll-back", branches: ["calendar", "flight", "hotel"] }, { kind: "capture-holds", branches: ["flight", "hotel"] }, { kind: "undo-final", branchId: "charge" }],
  });
  assert.ok(!record.events.some((e) => e.type === "rollback"), "the options are offered, never taken");
  assert.deepEqual(verifyRecord(record, w.keyring), { ok: true, problems: [] });
});

test("the first final step failing rolls back as with a single final step; the second never runs", async () => {
  const w = buildWorld({ paymentsFail: true });
  const record = await w.coordinator.run(twoFinals({ allowMultipleFinal: true }));
  assert.equal(record.state, "ABORTED");
  assert.ok(!w.effects.includes("email:sent"));
  assert.equal(record.branches.calendar, "COMPENSATED");
  assert.ok(!record.events.some((e) => e.type === "half-done"));
});

test("a gateway refuses a plan with two final steps that doesn't accept the risk, without relying on the coordinator", async () => {
  const w = buildWorld();
  const plan = twoFinals();
  const vote = await w.gateway.prepare({ txnId: plan.txnId, branchId: "approval:finance", planDigest: planDigest(plan), plan, leaseSeconds: 60 });
  assert.equal(vote.vote, "no");
  assert.match(JSON.stringify(vote), /at most one final-tier branch/);
  assert.equal(w.voteAsks.length, 0, "nobody was asked");
});

test("a coordinator that stopped between two final steps: recovery finds it half done, as a live run would", async () => {
  // Its log stops once the charge is committed, and its call to send the confirmation never returns.
  let dead = false;
  const store = new MemoryLog();
  const log: TxnLog = {
    append: (t, e) => { if (!dead) store.append(t, e); if (e.type === "committed" && e.data.branchId === "charge") dead = true; },
    keep: (t, item: LogItem) => { if (!dead) store.keep(t, item); },
  };
  const w: ReturnType<typeof buildWorld> = buildWorld({
    emailFail: true,
    coordinator: { log, participants: (id) => (id === w.email.id ? ({ ...w.email, commit: () => new Promise(() => {}) } as Participant) : [w.airline, w.hotel, w.calendar, w.payments, w.gateway].find((p) => p.id === id)) },
  });
  void w.coordinator.run(twoFinals({ allowMultipleFinal: true }));
  for (let i = 0; i < 100 && !dead; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(w.effects, ["calendar:created", "payments:charged"]);

  const signer = createSigner("agent://acme.com/coordinator-2");
  w.keyring.add(signer.publicJwk);
  const all = [w.airline, w.hotel, w.calendar, w.payments, w.email, w.gateway];
  const next = createCoordinator({ id: signer.id, signer, participants: (id) => all.find((p) => p.id === id), gateways: { "acme.com": w.gateway.id }, keyring: w.keyring });
  const [record] = await next.recover(store.entries);
  assert.equal(record.state, "NEEDS_ATTENTION");
  const half = record.events.find((e) => e.type === "half-done")?.data;
  assert.deepEqual({ ...half, message: undefined }, { failed: "confirm", message: undefined, done: ["charge"], notRun: [] });
  assert.deepEqual(w.effects, ["calendar:created", "payments:charged"], "no rollback, no capture");
  assert.deepEqual(verifyRecord(record, w.keyring), { ok: true, problems: [] });
});
