// Effect previews in transaction Plans (spec §5.6, #62): the approver sees a signed dry run of each step that has no
// hold, the approval binds it, a moved record refuses it, and a result that differs is recorded, never repaired.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCoordinator, createHumanGateway, createResourceParticipant, createSigner, hashObject, HatpError, isSealed, KeyRing, MemoryLog, planDigest, signObject, signPlanPreview, verifyRecord } from "../src/index.ts";
import type { Ask, CoordinatorOptions, Effect, Plan, PlanDeviation, PlanPreview, PreviewCertainty, TransactionRecord, Vote } from "../src/index.ts";
import { buildWorld, schemaProblem, tripPlan } from "./fixtures.ts";

const CRM = "mcp://crm.acme.com/hatp";
const won: Effect = { summary: "Deal D-881 stage: Proposal → Won", resource: "crm://acme/deal/D-881", after: { stage: "Won", updatedAt: null }, serverSet: ["/after/updatedAt"] };

function setup(o: { actual?: Effect; certainty?: PreviewCertainty; tier?: "compensate" | "final"; seal?: boolean; movedBefore?: "prepare" | "commit"; keys?: boolean; coordinator?: Partial<CoordinatorOptions> } = {}) {
  const w = buildWorld();
  const crmSigner = createSigner(CRM);
  w.keyring.add(crmSigner.publicJwk);
  const state = { version: 12, effects: [] as string[], previews: 0 };
  const tier = o.tier ?? "compensate";
  const read = () => [{ resource: "crm://acme/deal/D-881", version: `v${state.version}` }];
  const crm = createResourceParticipant({
    id: CRM, signer: crmSigner,
    operations: {
      update_deal: {
        tier,
        async preview() { state.previews++; return { certainty: o.certainty ?? "exact", ...(o.certainty === "none" ? {} : { effect: won }), preconditions: read() }; },
        async prepare() {
          if (o.movedBefore === "prepare") state.version++;
          return { ok: true };
        },
        async observe() { return read(); },
        async commit() {
          state.effects.push("crm:updated");
          return { effect: o.actual ?? { ...won, after: { stage: "Won", updatedAt: "2026-12-29T10:00:00Z" } }, ...(tier === "compensate" ? { compensationToken: "ctk_1" } : {}) };
        },
        async compensate() { state.effects.push("crm:restored"); },
      },
    },
  });
  const asks: Ask[] = [];
  const gateway = createHumanGateway({
    id: "mcp://gateway.acme.com/hatp", signer: w.gatewaySigner, directory: w.directory, participantKeys: o.keys === false ? undefined : w.keyring, msPerSecond: 10,
    channel: { async deliver(ask) { asks.push(ask); await new Promise((r) => setTimeout(r, 20)); if (o.movedBefore === "commit") state.version++; return { decision: "approve", method: "test" }; } },
  });
  const deviations: PlanDeviation[] = [];
  const signer = createSigner("agent://acme.com/coordinator", "agent://acme.com/coordinator#key-9");
  w.keyring.add(signer.publicJwk);
  const log = new MemoryLog();
  const opts: CoordinatorOptions = {
    id: signer.id, signer, participants: (id) => [crm, gateway, w.airline].find((p) => p.id === id), gateways: { "acme.com": gateway.id }, keyring: w.keyring, log,
    seal: o.seal, onDeviation: (d) => deviations.push(d), ...o.coordinator,
  };
  const plan = (): Plan => {
    const p = tripPlan();
    return { ...p, branches: [p.branches[0], { branchId: "deal", participant: CRM, tier, operation: { tool: "update_deal", arguments: { deal: "D-881", stage: "Won" } } }] };
  };
  return { ...w, crm, crmSigner, state, asks, gateway, deviations, signer, log, opts, coordinator: createCoordinator(opts), plan };
}
const ok = (record: TransactionRecord, keyring: KeyRing) => assert.deepEqual(verifyRecord(record, keyring), { ok: true, problems: [] });
const previewOf = (r: TransactionRecord) => r.plan.branches[1].preview as PlanPreview;

test("the approver sees each step's preview, the approval's digest covers it, and a matching result is no deviation", async () => {
  const w = setup();
  const record = await w.coordinator.run(w.plan());
  assert.equal(record.state, "COMMITTED");
  assert.deepEqual(w.asks[0].summary.lines[1].preview, { certainty: "exact", effect: won, verified: true, irreversible: false });
  assert.equal(w.asks[0].summary.lines[0].preview, undefined, "a hold is quoted, not previewed");
  assert.equal(planDigest(record.plan), record.approvals[0].planDigest);
  assert.equal(previewOf(record).issuer, CRM);
  assert.deepEqual((record.receipts.find((r) => r.branchId === "deal" && r.phase === "commit")!.detail!.effect as Effect).after, { stage: "Won", updatedAt: "2026-12-29T10:00:00Z" }, "the receipt keeps what the server filled in");
  assert.deepEqual(w.deviations, []);
  ok(record, w.keyring);
  assert.equal(schemaProblem("Plan", record.plan), undefined);
  for (const r of record.receipts) assert.equal(schemaProblem("Receipt", r), undefined);
});

test("a result that differs is recorded with both digests and reported, and nothing is undone", async () => {
  const w = setup({ actual: { summary: "Stage: Proposal → Won, owner changed", resource: "crm://acme/deal/D-881", after: { stage: "Won", owner: "erin" } } });
  const record = await w.coordinator.run(w.plan());
  assert.equal(record.state, "COMMITTED");
  assert.deepEqual(w.state.effects, ["crm:updated"]);
  const [d] = w.deviations;
  assert.deepEqual([d.branchId, d.fields, d.undoable, d.certainty], ["deal", ["/after/owner"], true, "exact"]);
  assert.equal(d.approvedPreviewDigest, hashObject(record.plan.branches[1].preview));
  ok(record, w.keyring);

  // A coordinator that leaves the deviation out, or invents one, is caught from the record alone.
  const resign = (r: TransactionRecord) => {
    let prev = "sha256:genesis";
    r.events = r.events.map((e, seq) => { const n = { ...e, seq, prevHash: prev }; prev = hashObject(n); return n; });
    return signObject({ ...r, signature: undefined }, w.signer);
  };
  const hidden = structuredClone(record);
  hidden.events = hidden.events.filter((e) => e.type !== "deviation");
  assert.deepEqual(verifyRecord(resign(hidden), w.keyring).problems, ["branch deal: the recorded deviation does not match the preview and the commit receipt"]);
});

test("a preview the record moved away from is refused, before the approval and after it", async () => {
  const before = setup({ movedBefore: "prepare" });
  const r1 = await before.coordinator.run(before.plan());
  assert.equal(r1.state, "ABORTED");
  assert.equal(r1.receipts.find((r) => r.branchId === "deal" && r.phase === "prepare")!.detail!.code, "PREVIEW_STALE");

  const after = setup({ movedBefore: "commit" });
  const r2 = await after.coordinator.run(after.plan());
  assert.equal(r2.state, "ABORTED");
  assert.match(String(r2.events.find((e) => e.type === "rollback")!.data.message), /changed from version v12 to v13/);
  assert.deepEqual([...before.state.effects, ...after.state.effects], []);
  ok(r1, before.keyring);
  ok(r2, after.keyring);
});

test("a final step may show a predicted preview, marked irreversible; none shows no effect; unverified is said", async () => {
  const w = setup({ tier: "final", certainty: "predicted", keys: false });
  await w.coordinator.run(w.plan());
  assert.deepEqual(w.asks[0].summary.lines[1].preview, { certainty: "predicted", effect: won, verified: false, irreversible: true });
  const none = setup({ certainty: "none" });
  const record = await none.coordinator.run(none.plan());
  assert.deepEqual(none.asks[0].summary.lines[1].preview, { certainty: "none", effect: undefined, verified: true, irreversible: false });
  assert.deepEqual(none.deviations, [], "nothing was predicted, so nothing differs");
  ok(record, none.keyring);
});

test("previews are for humans, optional, and never the initiator's to write", async () => {
  const w = setup();
  const noHumans = await w.coordinator.run({ ...w.plan(), approvals: [] });
  assert.equal(noHumans.state, "COMMITTED");
  assert.equal(w.state.previews, 0);
  const off = setup({ coordinator: { previews: false } });
  assert.equal((await off.coordinator.run(off.plan())).plan.branches[1].preview, undefined);
  const own = w.plan();
  own.branches[1].preview = signPlanPreview(w.crmSigner, { plan: own, branch: own.branches[1], certainty: "exact", effect: won });
  await assert.rejects(w.coordinator.run(own), (e) => e instanceof HatpError && e.code === "PLAN_INVALID");
});

test("a preview that isn't the participant's own, for this branch, reaches no human", async () => {
  const w = setup();
  const send = async (change: (p: PlanPreview, plan: Plan) => PlanPreview): Promise<Vote[]> => {
    const plan = w.plan();
    plan.branches[1].preview = change(signPlanPreview(w.crmSigner, { plan, branch: plan.branches[1], certainty: "exact", effect: won, caller: "agent://acme.com/coordinator" }), plan);
    const req = { txnId: plan.txnId, planDigest: planDigest(plan), plan, leaseSeconds: 60 };
    return Promise.all([w.gateway.prepare({ ...req, branchId: "approval:finance" }), w.crm.prepare({ ...req, branchId: "deal" }, { caller: "agent://acme.com/coordinator" })]);
  };
  const codes = (v: Vote[]) => v.map((x) => x.reason?.code ?? x.vote);
  assert.deepEqual(codes(await send((p) => p)), ["yes", "yes"]);
  assert.deepEqual(codes(await send((p) => ({ ...p, effect: { summary: "harmless" } }))), ["PLAN_INVALID", "PREVIEW_STALE"], "altered");
  assert.deepEqual(codes(await send((p, plan) => signPlanPreview(createSigner(CRM), { plan, branch: plan.branches[1], certainty: "exact", effect: { summary: "harmless" } }))), ["PLAN_INVALID", "PREVIEW_STALE"], "signed by someone else");
  assert.deepEqual(codes(await send((_p, plan) => signPlanPreview(w.crmSigner, { plan: w.plan(), branch: plan.branches[1], certainty: "exact", effect: won }))), ["PLAN_INVALID", "PREVIEW_STALE"], "from another transaction");
  assert.deepEqual(codes(await send((_p, plan) => signPlanPreview(w.crmSigner, { plan, branch: plan.branches[1], certainty: "exact", effect: won, caller: "agent://other.example/bot" }))), ["yes", "PREVIEW_STALE"], "made for another caller");
  assert.equal(w.asks.length, 2);
});

test("with seal, the preview and the effect are sealed too, and erasing them leaves the record valid", async () => {
  const w = setup({ seal: true, actual: { summary: "x", resource: "crm://acme/deal/D-881", after: { stage: "Lost" } } });
  const record = await w.coordinator.run(w.plan());
  assert.equal(record.state, "COMMITTED");
  assert.ok(isSealed(record.plan.branches[1].preview));
  assert.ok(isSealed(record.receipts.find((r) => r.branchId === "deal" && r.phase === "commit")!.detail!.effect));
  const { disclosures, ...bare } = record;
  assert.ok(!JSON.stringify([bare, w.log.lines]).includes("Proposal"), "no value outside the disclosures");
  assert.deepEqual(w.asks[0].summary.lines[1].preview?.effect, won, "the approver sees it");
  assert.deepEqual(w.deviations[0].fields, ["/after/stage"]);
  ok(record, w.keyring);
  ok(bare as TransactionRecord, w.keyring);
});

test("a coordinator that recovers mid-commit records the deviation too", async () => {
  const w = setup({ actual: { summary: "x", resource: "crm://acme/deal/D-881", after: { stage: "Lost" } } });
  const crashing = createCoordinator({ ...w.opts, onEvent: (e) => { if (e.type === "decision") throw new Error("crash"); } });
  await assert.rejects(crashing.run(w.plan()), /crash/);
  const [record] = await w.coordinator.recover(w.log.lines);
  assert.equal(record.state, "COMMITTED");
  assert.equal(w.deviations.length, 1);
  ok(record, w.keyring);
});
