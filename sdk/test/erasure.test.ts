// Erasure (spec/hatp-journal.md J§6.5, spec/hatp-v0.1.md §8.6, #112): a sealing Recorder chains salted digests of personal values and keeps
// the values in a vault. Erasing deletes them there and chains an `erased` event; the chain and the Recorder's
// signature still verify, and the values never come back, not from the record, the log or a restart.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { buildWorld, tripPlan } from "./fixtures.ts";
import { callDigest, createRecorder, planDigest, seal, verifyRecord, createSigner, DirectoryVault, executeReceipt, HatpError, isSealed, KeyRing, MemoryVault, opened, readRecorderLog, RecorderFileLog, verifyRunRecord } from "../src/index.ts";
import type { Disclosures, JournalServer, PrepareRequest, RunRecord, Vault } from "../src/index.ts";

const agent = "agent://acme.com/sales-bot";
const jane = "jane.doe@example.org";

const schema = JSON.parse(readFileSync(new URL("../../spec/schemas/hatp.schema.json", import.meta.url), "utf8"));
const ajv = new Ajv2020.default({ allErrors: true, strict: false });
addFormats.default(ajv);
ajv.addSchema(schema);
const fitsSchema = (r: RunRecord) => {
  const v = ajv.getSchema(`${schema.$id}#/$defs/RunRecord`)!;
  assert.ok(v(JSON.parse(JSON.stringify(r))), ajv.errorsText(v.errors));
};

/** A CRM whose calls can be undone for one hour, on a clock the test moves. */
function world(o: { seal?: boolean; vault?: Vault; log?: string } = {}) {
  let t = Date.parse("2026-12-01T09:00:00Z");
  const now = () => t;
  const signer = createSigner("mcp://crm.acme.com/hatp");
  const crm: JournalServer = {
    id: signer.id,
    undo: { add_contact: { kind: "compensate", windowSeconds: 3600 }, add_note: { kind: "compensate", windowSeconds: 3600 } },
    async call({ tool, arguments: args, journal }) {
      return { result: { id: `C-${journal.seq}0`, email: args.email }, journal: {
        entryId: journal.entryId,
        undo: { kind: "compensate", undoBy: new Date(now() + 3_600_000).toISOString() },
        compensationToken: `ctk_${journal.entryId}`,
        effect: { summary: `${tool} for ${String(args.email)}`, resource: `crm://acme/contacts/C-${journal.seq}0`, version: "v1", after: { email: args.email } },
        receipt: executeReceipt(signer, { runId: journal.runId, entryId: journal.entryId, callDigest: callDigest({ runId: journal.runId, entryId: journal.entryId, tool, arguments: args }) }),
      } };
    },
  };
  const rec = createSigner("mcp://recorder.acme.com/hatp");
  const keyring = new KeyRing().add(signer.publicJwk);
  const vault = o.vault ?? new MemoryVault();
  const boot = () => createRecorder({
    id: rec.id, signer: rec, servers: (id) => (id === crm.id ? crm : undefined), keyring, now,
    ...(o.seal === false ? {} : { seal: { vault } }),
    log: o.log ? new RecorderFileLog(o.log) : undefined,
  });
  const verify = (r: RunRecord, x: { withheld?: boolean } = {}) => verifyRunRecord(r, { recorderKeys: [rec.publicJwk], keyring, ...x });
  return { boot, recorder: boot(), crm, vault, verify, later: (s: number) => { t += s * 1000; } };
}

test("a sealing Recorder chains seals and discloses the values beside the record, outside its signature", async () => {
  const w = world();
  const run = w.recorder.startRun({ agent });
  await w.recorder.call(run, { participant: w.crm.id, tool: "add_contact", arguments: { email: jane, name: "Jane Doe" } });
  const r = w.recorder.get(run);
  const e = r.entries[0];
  for (const f of ["arguments", "effect"] as const) assert.ok(isSealed(e[f]), `${f} is chained as a seal`);
  assert.ok(!JSON.stringify({ ...r, disclosures: undefined }).includes(jane), "nothing outside the disclosures names her");
  assert.deepEqual(opened(e.arguments, r.disclosures), { email: jane, name: "Jane Doe" });
  assert.equal(e.undo?.kind, "compensate", "what the Recorder needs to reason about stays in the clear");
  assert.deepEqual(w.verify(r), { ok: true, problems: [] });
  fitsSchema(r);

  // A disclosure that doesn't match its seal is caught; so is a value that doesn't match callDigest.
  const d = (e.arguments as unknown as { sealed: string }).sealed;
  const forged = { ...r, disclosures: { ...r.disclosures, [d]: { ...r.disclosures![d], value: { email: "someone@else.org", name: "Jane Doe" } } } };
  assert.ok(w.verify(forged).problems.some((p) => p.includes("doesn't match its seal")));
  // Without disclosures the record still verifies, but says which values are neither disclosed nor erased.
  const bare = { ...r, disclosures: {} };
  assert.ok(w.verify(bare).problems.some((p) => p.includes("e1: arguments is sealed, neither disclosed nor erased")));
  assert.deepEqual(w.verify(bare, { withheld: true }), { ok: true, problems: [] }, "shared with values withheld on purpose");
});

test("erase waits for the undo window, then removes the values for good while the chain still verifies", async () => {
  const w = world();
  const run = w.recorder.startRun({ agent });
  await w.recorder.call(run, { participant: w.crm.id, tool: "add_contact", arguments: { email: jane } });
  await w.recorder.call(run, { participant: w.crm.id, tool: "add_note", arguments: { email: "sam@example.org" } });
  const before = w.recorder.get(run);

  await assert.rejects(w.recorder.erase(run, { entries: ["e1"], by: "human://acme.com/dpo" }), (e: HatpError) => e.code === "INVALID_STATE" && /can still be undone/.test(e.message));
  await assert.rejects(w.recorder.erase(run, { entries: ["e9"], by: "human://acme.com/dpo" }), (e: HatpError) => e.code === "PLAN_INVALID");

  w.later(3601);
  const ev = await w.recorder.erase(run, { entries: ["e1"], by: "human://acme.com/dpo" });
  assert.equal(ev.type, "erased");
  assert.equal(ev.seals.length, 2, "e1's arguments and effect");
  for (const d of ev.seals) assert.equal(w.vault.get(d), undefined, "gone from the vault");

  const r = await w.recorder.closeRun(run);
  assert.deepEqual(w.verify(r), { ok: true, problems: [] });
  assert.ok(!JSON.stringify(r).includes(jane), "her address is nowhere in the record");
  assert.ok(JSON.stringify(r).includes("sam@example.org"), "the other entry's values are still disclosed");
  assert.deepEqual(r.entries[0].arguments, before.entries[0].arguments, "the seal itself is unchanged");
  assert.equal(r.entries[0].callDigest, before.entries[0].callDigest);
  fitsSchema(r);
  assert.equal(w.recorder.review(run).closed[0].summary, undefined, "the Recorder itself no longer knows the summary");

  // Putting an erased value back is caught: an erasure is final.
  const back = { ...r, disclosures: { ...r.disclosures, ...Object.fromEntries(ev.seals.map((d) => [d, before.disclosures![d]])) } };
  assert.ok(w.verify(back).problems.some((p) => p.includes("disclosed after it was erased")));
  // Dropping the erased event breaks the chain.
  const hidden = { ...r, events: r.events.filter((x) => x.type !== "erased") };
  assert.ok(w.verify(hidden).problems.some((p) => p.includes("hash chain")) || !w.verify(hidden).ok);

  await assert.rejects(w.recorder.erase(run, { entries: ["e1"], by: "human://acme.com/dpo" }), (e: HatpError) => e.code === "INVALID_STATE", "nothing left to erase");
});

test("the log keeps only seals; a restart reads values from the vault, and erased ones stay erased", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hatp-erase-"));
  const logPath = join(dir, "recorder.log");
  const vault = new DirectoryVault(join(dir, "vault"));
  const w = world({ vault, log: logPath });
  const run = w.recorder.startRun({ agent });
  await w.recorder.call(run, { participant: w.crm.id, tool: "add_contact", arguments: { email: jane } });
  await w.recorder.call(run, { participant: w.crm.id, tool: "add_note", arguments: { email: "sam@example.org" } });
  assert.ok(!readFileSync(logPath, "utf8").includes(jane), "no plaintext in the log: not the intent, entry, effect or identifiers");
  const files = readdirSync(join(dir, "vault")).length;
  assert.ok(files >= 4, "intent, entry and identifier values are in the vault");

  w.later(3601);
  await w.recorder.erase(run, { entries: ["e1"], by: "human://acme.com/dpo" });
  const all = readdirSync(join(dir, "vault")).map((f) => readFileSync(join(dir, "vault", f), "utf8")).join("\n");
  assert.ok(!all.includes(jane), "nothing of hers is left in the vault: not even the intent or the identifiers");
  assert.ok(all.includes("sam@example.org"));

  const second = w.boot();
  const rec = await second.recover(readRecorderLog(logPath));
  assert.deepEqual(rec.refused, []);
  const r = second.get(run);
  assert.deepEqual(w.verify(r), { ok: true, problems: [] });
  assert.ok(!JSON.stringify(r).includes(jane));
  assert.deepEqual(opened(r.entries[1].arguments, r.disclosures), { email: "sam@example.org" }, "what wasn't erased is read back");

  assert.throws(() => createRecorder({ id: "mcp://r", signer: createSigner("mcp://r"), servers: () => undefined, seal: {}, log: new RecorderFileLog(join(dir, "x.log")) }), (e: HatpError) => e.code === "PLAN_INVALID", "a log with an in-memory vault would lose every value on restart");
});

test("a Recorder that doesn't seal writes records as before and can't erase", async () => {
  const w = world({ seal: false });
  const run = w.recorder.startRun({ agent });
  await w.recorder.call(run, { participant: w.crm.id, tool: "add_contact", arguments: { email: jane } });
  const r = w.recorder.get(run);
  assert.equal(r.disclosures, undefined);
  assert.deepEqual(r.entries[0].arguments, { email: jane });
  assert.deepEqual(w.verify(r), { ok: true, problems: [] });
  w.later(3601);
  await assert.rejects(w.recorder.erase(run, { entries: ["e1"], by: "human://acme.com/dpo" }), (e: HatpError) => e.code === "NOT_SUPPORTED");
});

test("v0.1: a sealing coordinator digests only seals; each participant sees its own values, the approver all", async () => {
  const w = buildWorld({ coordinator: { seal: true } });
  const seen: Record<string, Disclosures | undefined> = {};
  for (const p of [w.airline, w.hotel, w.payments]) {
    const prepare = p.prepare.bind(p);
    p.prepare = (req: PrepareRequest) => {
      seen[req.branchId] = req.disclosures;
      return prepare(req);
    };
  }
  const record = await w.coordinator.run(tripPlan());
  assert.equal(record.state, "COMMITTED");
  assert.ok(w.effects.includes("airline:ticketed:14C"), "the airline opened its own arguments and acted on them");
  assert.ok(record.plan.branches.every((b) => isSealed(b.operation.arguments)));
  assert.ok(!JSON.stringify({ ...record, disclosures: undefined }).includes("corp-dana"), "not in the plan, approvals, receipts or events");
  assert.ok(!JSON.stringify(w.log).includes("corp-dana"), "nor in the coordinator's log");
  assert.deepEqual(Object.values(seen.flight ?? {}).map((d) => d.value), [{ flight: "UA 1520", seat: "14C" }], "the airline is told its own values only");
  assert.ok(!JSON.stringify(seen.hotel).includes("14C"));
  assert.deepEqual(w.voteAsks[0].summary.lines.find((l) => l.tool === "charge_card")?.arguments, { card: "corp-dana" }, "the approver sees every value");
  assert.deepEqual(verifyRecord(record, w.keyring), { ok: true, problems: [] });

  // Erasing is deleting the disclosures: the signature, the plan digest and every approval still verify.
  assert.deepEqual(verifyRecord({ ...record, disclosures: {} }, w.keyring), { ok: true, problems: [] });
  const [d] = Object.keys(record.disclosures!);
  const forged = { ...record, disclosures: { [d]: { ...record.disclosures![d], value: { card: "someone-else" } } } };
  assert.ok(verifyRecord(forged, w.keyring).problems.some((p) => p.includes("doesn't match its seal")));
});

test("v0.1: a participant refuses a sealed branch it isn't disclosed, and so does a gateway", async () => {
  const w = buildWorld();
  const plan = tripPlan();
  const s = seal(plan.branches[0].operation.arguments);
  plan.branches[0].operation.arguments = s.seal as unknown as Record<string, unknown>;
  const req = { txnId: plan.txnId, branchId: "flight", planDigest: planDigest(plan), plan, leaseSeconds: 60 };
  const none = await w.airline.prepare(req);
  assert.deepEqual([none.vote, none.reason?.code], ["no", "PLAN_MISMATCH"]);
  assert.match(none.reason!.message, /sealed: no disclosure/);
  const wrong = { [s.seal.sealed]: { ...s.disclosure, value: { flight: "UA 1520", seat: "1A" } } };
  const forged = await w.airline.prepare({ ...req, disclosures: wrong });
  assert.deepEqual([forged.vote, forged.reason?.code], ["no", "PLAN_MISMATCH"]);
  assert.deepEqual(w.effects, [], "nothing was held");
  const vote = await w.gateway.prepare({ ...req, branchId: "approval:finance" });
  assert.equal(vote.vote, "no");
  assert.equal(vote.reason?.code, "PLAN_MISMATCH", "an approver is never asked about values they can't see");
});
