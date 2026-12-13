// Inferred dependencies (spec/hatp-journal.md J§6.1, #61): when neither the participant nor the host says what a
// call used, an argument holding an identifier an earlier call returned links the two, marked `inferred`. Only a
// reviewer turns one into `confirmed`; nothing promotes it to `declared`.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { callDigest, createRecorder, createSigner, executeReceipt, HatpError, identifiersIn, isIdentifier, KeyRing, readRecorderLog, RecorderFileLog, signObject, verifyRunRecord } from "../src/index.ts";
import type { JournalServer, Receipt, RunRecord } from "../src/index.ts";

const dana = "human://acme.com/dana";
const agent = "agent://acme.com/sales-bot";

const schema = JSON.parse(readFileSync(new URL("../../spec/schemas/hatp.schema.json", import.meta.url), "utf8"));
const ajv = new Ajv2020.default({ allErrors: true, strict: false });
addFormats.default(ajv);
ajv.addSchema(schema);
const fitsSchema = (r: RunRecord) => {
  const v = ajv.getSchema(`${schema.$id}#/$defs/RunRecord`)!;
  assert.ok(v(JSON.parse(JSON.stringify(r))), ajv.errorsText(v.errors));
};

/**
 * A CRM that says nothing about what its calls used (no effect.uses), unless `declares` is set. Each tool's result
 * is what `results` gives for its arguments.
 */
function crm(results: Record<string, (args: Record<string, unknown>) => unknown>, o: { declares?: boolean } = {}) {
  const signer = createSigner("mcp://crm.acme.com/hatp");
  let n = 0;
  const s: JournalServer & { signer: typeof signer } = {
    id: signer.id, signer,
    undo: Object.fromEntries(Object.keys(results).map((t) => [t, { kind: "compensate" as const, windowSeconds: 86400 }])),
    async call({ tool, arguments: args, journal }) {
      n++;
      return { result: results[tool](args), journal: {
        entryId: journal.entryId,
        undo: { kind: "compensate", undoBy: new Date(Date.now() + 86_400_000).toISOString() },
        compensationToken: `ctk_${journal.entryId}`,
        effect: { summary: `${tool} #${n}`, resource: `crm://acme/${tool}/${n}`, version: "v1", ...(o.declares ? { uses: [] } : {}) },
        receipt: executeReceipt(signer, { runId: journal.runId, entryId: journal.entryId, callDigest: callDigest({ runId: journal.runId, entryId: journal.entryId, tool, arguments: args }) }),
      } };
    },
    async compensate(req) {
      return { receipt: signObject<Receipt>({ type: "hatp.receipt", txnId: req.txnId, branchId: req.branchId, planDigest: req.planDigest, phase: "compensate", outcome: "reversed", detail: { effect: { summary: "undone", versionBefore: "v1", version: "v2", sideEffects: [] } }, issuedAt: new Date().toISOString(), issuer: signer.id }, signer) };
    },
  };
  return s;
}

const tools = {
  create_contact: () => ({ content: [{ type: "text", text: "Created contact C-17 (Globex)." }], structuredContent: { id: "C-17", status: "Active" }, _meta: { "hatp/journal": { compensationToken: "ctk_secret-9" } } }),
  create_task: () => ({ content: [{ type: "text", text: "Task T-4 created." }], structuredContent: { id: "T-4", due: "2026-11-04", status: "Active" } }),
  update_contact: () => ({ ok: true }),
};

function world(o: { replace?: boolean; declares?: boolean; log?: string } = {}) {
  const c = crm(tools, { declares: o.declares });
  const signer = createSigner("mcp://recorder.acme.com/hatp");
  const keyring = new KeyRing().add(c.signer.publicJwk);
  const boot = () => createRecorder({
    id: signer.id, signer, servers: (id) => (id === c.id ? c : undefined), keyring,
    inferredLinks: o.replace ? "replace-default" : undefined,
    reversal: { approver: "human://acme.com/role/team-lead", selfApprove: true, retries: 0 },
    log: o.log ? new RecorderFileLog(o.log) : undefined,
  });
  const recorder = boot();
  const call = (r: typeof recorder, run: string, tool: keyof typeof tools, args: Record<string, unknown>) => r.call(run, { participant: c.id, tool, arguments: args });
  const verify = (r: RunRecord) => verifyRunRecord(r, { recorderKeys: [signer.publicJwk], keyring });
  return { recorder, boot, call, verify };
}

const links = (r: RunRecord, entryId: string) => r.entries.find((e) => e.entryId === entryId)!.dependsOn.map((l) => `${l.entryId}:${l.source}${l.argument ? ` ${l.argument}` : ""}`);

test("identifiers are specific values: IDs, URIs and emails, not words, dates or small numbers", () => {
  for (const t of ["C-17", "D-881", "crm://acme/deal/D-881", "buyer@globex.com", "4821337", "ord_9QwX2"]) assert.ok(isIdentifier(t), t);
  for (const t of ["Won", "Active", "2026-11-04", "2026-11-04T10:00:00Z", "14:30", "12345", "v13", "Globex", "two words1"]) assert.ok(!isIdentifier(t), t);
  assert.deepEqual(identifiersIn({ note: "Follow up on D-881, then C-17.", _meta: { token: "ctk_secret-9" } }), [{ id: "D-881", at: "/note" }, { id: "C-17", at: "/note" }], "inside sentences; never from _meta");
});

test("an argument holding an ID an earlier call returned is an inferred link; the default still covers the rest", async () => {
  const w = world();
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  await w.call(w.recorder, run, "create_contact", { name: "Globex" });
  await w.call(w.recorder, run, "create_task", { title: "Call back", status: "Active" });  // "Active" matches a word, not an ID
  await w.call(w.recorder, run, "update_contact", { contact: "C-17", note: "due 2026-11-04" }); // the date matches e2's, and doesn't count
  const r = await w.recorder.closeRun(run);
  assert.deepEqual(links(r, "e2"), ["e1:default"]);
  assert.deepEqual(links(r, "e3"), ["e1:inferred /contact", "e2:default"]);
  assert.equal(r.dependencies, undefined, "the default policy isn't written into the header");
  assert.deepEqual(w.verify(r), { ok: true, problems: [] });
  fitsSchema(r);

  // The default still pulls e3 into a reversal of e2: matching values misses implicit dependencies.
  const plan = await w.recorder.startReversal(run, { scope: { entries: ["e2"] }, requestedBy: dana });
  assert.ok(plan.state === "PREPARING" && plan.plan.branches.some((b) => b.operation.undo === "e3"));
});

test("with replace-default, inferred links stand alone, the header says so, and a reversal pulls in less", async () => {
  const w = world({ replace: true });
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  await w.call(w.recorder, run, "create_contact", { name: "Globex" });
  await w.call(w.recorder, run, "create_task", { title: "Call back" });
  await w.call(w.recorder, run, "update_contact", { contact: "crm://acme/create_contact/1" }); // the resource itself matches too
  const r = w.recorder.get(run);
  assert.equal(r.dependencies, "inferred-replaces-default");
  assert.deepEqual(links(r, "e2"), ["e1:default"], "no identifier matched: the default stays");
  assert.deepEqual(links(r, "e3"), ["e1:inferred /contact"]);
  assert.deepEqual(w.verify(r), { ok: true, problems: [] });
  const reversal = await w.recorder.reverse(run, { scope: { entries: ["e2"] }, requestedBy: dana });
  assert.ok(reversal.state === "COMMITTED");
  assert.deepEqual(Object.keys(reversal.outcomes), ["e2"], "e3 used e1's contact, not e2's task");
  // The header is in the chain's first link: dropping the setting breaks it.
  assert.ok(!w.verify({ ...r, dependencies: undefined }).ok);
});

test("a participant that declares effect.uses is believed: nothing is inferred over its word", async () => {
  const w = world({ declares: true });
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  await w.call(w.recorder, run, "create_contact", { name: "Globex" });
  await w.call(w.recorder, run, "update_contact", { contact: "C-17" });
  assert.deepEqual(links(w.recorder.get(run), "e2"), []);
});

test("a reviewer confirms an inferred link: it reads confirmed, with who and when, and verifies", async () => {
  const w = world();
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  await w.call(w.recorder, run, "create_contact", {});
  await w.call(w.recorder, run, "create_task", {});
  await w.call(w.recorder, run, "update_contact", { contact: "C-17" });
  const refused = (code: string) => (e: unknown) => e instanceof HatpError && e.code === code;
  await assert.rejects(w.recorder.confirmLink(run, { entryId: "e3", dependsOn: "e2", by: dana }), refused("PLAN_INVALID"), "a default link isn't inferred");
  await assert.rejects(w.recorder.confirmLink(run, { entryId: "e3", dependsOn: "e1", by: agent }), refused("PLAN_INVALID"), "an agent can't confirm");
  const ev = await w.recorder.confirmLink(run, { entryId: "e3", dependsOn: "e1", by: dana });
  await assert.rejects(w.recorder.confirmLink(run, { entryId: "e3", dependsOn: "e1", by: dana }), refused("INVALID_STATE"));

  const r = w.recorder.get(run);
  assert.deepEqual(r.entries[2].dependsOn[0], { entryId: "e1", source: "inferred", argument: "/contact" }, "the entry itself is never edited");
  assert.deepEqual(r.events.at(-1), ev);
  assert.deepEqual(w.verify(r), { ok: true, problems: [] });
  fitsSchema(r);
  const plan = await w.recorder.startReversal(run, { scope: { entries: ["e1"] }, requestedBy: dana });
  assert.ok(plan.state === "PREPARING");

  // A confirmation of a link the entry doesn't carry as inferred is caught offline.
  const forged = structuredClone(r);
  forged.entries[2].dependsOn[0].source = "default";
  assert.ok(w.verify(forged).problems.some((p) => /confirmation of e3 → e1: no such inferred link/.test(p)));
});

test("a restarted Recorder still infers links to calls made before the restart, and keeps confirmations", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "hatp-deps-")), "recorder.jsonl");
  const w = world({ log: path });
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  await w.call(w.recorder, run, "create_contact", {});
  await w.call(w.recorder, run, "update_contact", { contact: "C-17" });
  await w.recorder.confirmLink(run, { entryId: "e2", dependsOn: "e1", by: dana });

  const after = w.boot();
  await after.recover(readRecorderLog(path));
  await w.call(after, run, "update_contact", { contact: "C-17" });
  const r = after.get(run);
  assert.deepEqual(links(r, "e3"), ["e1:inferred /contact", "e2:default"]);
  assert.deepEqual(w.verify(r), { ok: true, problems: [] });
  await assert.rejects(after.confirmLink(run, { entryId: "e2", dependsOn: "e1", by: dana }), (e: unknown) => e instanceof HatpError && e.code === "INVALID_STATE", "the confirmation was recovered");
});
