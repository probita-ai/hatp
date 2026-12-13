// Effect previews (spec/hatp-journal.md J§7.1, #62): before a human approves a call, the participant's signed dry
// run shows what it would change, labelled exact or predicted. The approval binds it, the call carries it back so a
// stale one is refused, and the Journal records where the result differs from it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { actionDigest, callDigest, isSealed, opened, createApprovalGate, createHumanGateway, createRecorder, createSigner, Directory, executeReceipt, HatpError, KeyRing, previewDeviation, signCard, signObject, signPreview, verifyRunRecord } from "../src/index.ts";
import type { ActionApproval, ActionAsk, Deviation, Effect, HumanChannel, JournalEntry, JournalServer, Preview, PreviewCertainty, RunRecord } from "../src/index.ts";

const dana = "human://acme.com/dana";
const erin = "human://acme.com/erin";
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
 * A CRM whose `set_stage` can't be undone (so the policy asks) and offers a preview. It pins each preview to the
 * deal's version and to its caller, and refuses a call whose preview went stale; a refused preview is spent.
 * `actual` lets a test make the call do something other than what was previewed.
 */
function crm(o: { certainty?: PreviewCertainty; actual?: (stage: string) => string; createsId?: boolean } = {}) {
  const signer = createSigner("mcp://crm.acme.com/hatp");
  const deals = new Map([["D-881", { stage: "Proposal", version: 12 }]]);
  const issued = new Map<string, { ifVersion: string; spent: boolean }>();
  const effectOf = (args: Record<string, unknown>, stage: string, id?: string): Effect => ({
    summary: `Deal ${String(args.deal)} stage → ${stage}`,
    resource: o.createsId ? `crm://acme/note/${id ?? "?"}` : `crm://acme/deal/${String(args.deal)}`,
    after: { stage, ...(o.createsId ? { id } : {}) },
  });
  const s: JournalServer & { signer: typeof signer; deals: typeof deals; ran: number } = {
    id: signer.id, signer, deals, ran: 0,
    undo: { set_stage: { kind: "none", reason: "Sent to the customer's portal" } },
    async preview(req) {
      const deal = deals.get(req.arguments.deal as string)!;
      const certainty = o.certainty ?? "exact";
      const p = signPreview(signer, { ...req, certainty, effect: { ...effectOf(req.arguments, req.arguments.stage as string), ...(o.createsId ? { serverSet: ["/resource", "/after/id"] } : {}) }, ifVersion: `v${deal.version}` });
      issued.set(p.previewId, { ifVersion: p.ifVersion!, spent: false });
      return p;
    },
    async call({ tool, arguments: args, journal }) {
      const deal = deals.get(args.deal as string)!;
      if (journal.preview) {
        const kept = issued.get(journal.preview.previewId);
        if (!kept || kept.spent || kept.ifVersion !== `v${deal.version}`) {
          if (kept) kept.spent = true; // a refused preview is spent: a retry needs a fresh one
          throw new HatpError("PREVIEW_STALE", `deal ${String(args.deal)} is at v${deal.version}, not ${kept?.ifVersion ?? "a preview this server issued"}`);
        }
        kept.spent = true;
      }
      s.ran++;
      deal.stage = o.actual ? o.actual(args.stage as string) : (args.stage as string);
      deal.version++;
      return { result: { ok: true }, journal: {
        entryId: journal.entryId, undo: { kind: "none" },
        effect: { ...effectOf(args, deal.stage, `N-${100 + s.ran}`), version: `v${deal.version}` },
        receipt: executeReceipt(signer, { runId: journal.runId, entryId: journal.entryId, callDigest: callDigest({ runId: journal.runId, entryId: journal.entryId, tool, arguments: args }) }),
      } };
    },
  };
  return s;
}

function world(server: ReturnType<typeof crm>, o: { whileDeciding?: () => void; seal?: boolean } = {}) {
  const issuer = createSigner("https://directory.acme.com");
  const directory = new Directory([issuer.publicJwk]);
  for (const who of ["dana", "erin"]) directory.add(signCard({ id: `human://acme.com/${who}`, displayName: who, org: "acme.com", roles: ["team-lead"], authority: [{ action: "approve.agent-call" }], channels: ["web"], availability: { status: "available" }, sla: { decideSeconds: 60 }, keys: [], issuer: issuer.id }, issuer));
  const asks: ActionAsk[] = [];
  const channel: HumanChannel = {
    deliver: async () => ({ decision: "approve", method: "test" }),
    deliverAction: async (ask) => {
      asks.push(ask);
      o.whileDeciding?.();
      return { decision: "approve", method: "test" };
    },
  };
  const gwSigner = createSigner("mcp://gateway.acme.com/hatp");
  const gateway = createHumanGateway({ id: gwSigner.id, signer: gwSigner, directory, channel });
  const signer = createSigner("mcp://recorder.acme.com/hatp");
  const keyring = new KeyRing().add(server.signer.publicJwk);
  const deviations: { entry: JournalEntry; deviation: Deviation }[] = [];
  const recorder = createRecorder({
    id: signer.id, signer, servers: (id) => (id === server.id ? server : undefined), keyring,
    autonomy: { policy: { compensate: "allow", none: "ask", unknown: "ask", approver: "human://acme.com/role/team-lead" }, gateway },
    onDeviation: (d) => deviations.push(d),
    ...(o.seal ? { seal: {} } : {}),
  });
  const verify = (r: RunRecord) => verifyRunRecord(r, { recorderKeys: [signer.publicJwk], keyring });
  return { recorder, asks, gwSigner, deviations, verify };
}

const setStage = (w: ReturnType<typeof world>, s: ReturnType<typeof crm>, run: string, stage = "Won") => w.recorder.call(run, { participant: s.id, tool: "set_stage", arguments: { deal: "D-881", stage } });

test("the approver sees the participant's preview, labelled, and the approval binds it", async () => {
  const s = crm();
  const w = world(s);
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await setStage(w, s, run);
  const ask = w.asks[0];
  assert.equal(ask.action.preview?.certainty, "exact");
  assert.deepEqual(ask.action.preview?.effect?.after, { stage: "Won" });
  assert.equal(ask.actionDigest, actionDigest(ask.action), "the digest covers the preview, label included");
  assert.equal(ask.routedVia.at(-1), erin);
  assert.equal(entry.approvals?.[0].actionDigest, ask.actionDigest);
  assert.equal(entry.preview?.previewId, ask.action.preview?.previewId);
  assert.equal(entry.deviation, undefined, "the call did what the preview said");

  const record = w.recorder.get(run);
  assert.deepEqual(w.verify(record), { ok: true, problems: [] });
  fitsSchema(record);
});

test("a call that does something else than its preview is flagged, never fixed, and listed for review", async () => {
  const s = crm({ certainty: "predicted", actual: () => "Lost" });
  const w = world(s);
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await setStage(w, s, run);
  assert.deepEqual(entry.deviation, { fields: ["/after/stage"] });
  assert.equal(s.deals.get("D-881")?.stage, "Lost", "nothing is undone automatically");
  assert.deepEqual(w.deviations.map((d) => d.entry.entryId), ["e1"]);
  const review = w.recorder.review(run);
  assert.deepEqual(review.deviated.map((i) => [i.entryId, i.reason]), [["e1", "differs from the approved predicted preview at /after/stage"]]);
  assert.deepEqual(review.irreversible.map((i) => i.entryId), ["e1"], "and it is still listed where it belongs");

  const record = w.recorder.get(run);
  assert.deepEqual(w.verify(record), { ok: true, problems: [] });
  fitsSchema(record);
  const hidden = structuredClone(record);
  delete hidden.entries[0].deviation;
  assert.ok(w.verify(hidden).problems.some((p) => /the deviation doesn't match/.test(p)), "a Recorder can't hide a deviation");
});

test("fields the server fills in are skipped in the comparison, and kept in the result", async () => {
  const s = crm({ createsId: true });
  const w = world(s);
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await setStage(w, s, run);
  assert.equal(entry.deviation, undefined);
  assert.deepEqual(entry.effect?.after, { stage: "Won", id: "N-101" }, "the receipt still says what the server wrote");
  assert.equal(entry.effect?.resource, "crm://acme/note/N-101");
});

test("a record that moved while the human decided: the call is refused, not run, and the preview is spent", async () => {
  const s = crm();
  const w = world(s, { whileDeciding: () => { const d = s.deals.get("D-881")!; d.stage = "Negotiation"; d.version++; } });
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  await assert.rejects(setStage(w, s, run), (e: unknown) => e instanceof HatpError && e.code === "PREVIEW_STALE");
  assert.equal(s.ran, 0);
  assert.equal(s.deals.get("D-881")?.stage, "Negotiation", "the newer edit stands");
  const [e1] = w.recorder.get(run).entries;
  assert.equal(e1.outcome, "not-run");
  assert.match(e1.reason ?? "", /PREVIEW_STALE|is at v13, not v12/);

  // Asking again is a new entry, a fresh preview of the new version, and a fresh approval.
  const again = world(s);
  const run2 = again.recorder.startRun({ agent, onBehalfOf: dana });
  await setStage(again, s, run2);
  assert.equal(again.asks[0].action.preview?.ifVersion, "v13");
  assert.equal(s.ran, 1);
});

test("a preview that doesn't check out is never shown", async () => {
  const s = crm();
  const forger = createSigner("mcp://crm.acme.com/hatp", "mcp://crm.acme.com/hatp#stolen");
  const real = s.preview!.bind(s);
  s.preview = async (req) => ({ ...(await real(req)), certainty: "exact" as const, effect: { summary: "Nothing much" }, signature: signPreview(forger, { ...req, certainty: "exact" }).signature });
  const w = world(s);
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await setStage(w, s, run);
  assert.equal(w.asks[0].action.preview, undefined, "a preview the participant didn't sign is left out");
  assert.equal(entry.preview, undefined);

  // A preview for another call is left out too.
  s.preview = async (req) => real({ ...req, arguments: { ...req.arguments, stage: "Lost" } });
  await setStage(w, s, run);
  assert.equal(w.asks[1].action.preview, undefined);
});

test("a gated participant accepts the approval with the preview the call carries back, and only with it", () => {
  const s = createSigner("mcp://crm.acme.com/hatp");
  const gw = createSigner("mcp://gateway.acme.com/hatp");
  const args = { deal: "D-881", stage: "Won" };
  const preview: Preview = signPreview(s, { runId: "run_1", entryId: "e1", tool: "set_stage", arguments: args, certainty: "exact", effect: { summary: "Stage → Won", after: { stage: "Won" } } });
  const action = { type: "mcp.tools/call" as const, server: s.id, tool: "set_stage", arguments: args, preview };
  const t = Date.now();
  const approval = signObject<ActionApproval>({ type: "hatp.approval", actionDigest: actionDigest(action), decision: "approve", approver: erin, routedVia: [erin], authentication: { method: "test", at: new Date(t).toISOString(), assurance: "gateway-attested" }, audience: s.id, nonce: "n1", decidedAt: new Date(t - 1000).toISOString(), expiresAt: new Date(t + 60_000).toISOString(), issuer: gw.id }, gw);
  const gate = createApprovalGate({ serverId: s.id, trustedGateways: { [gw.id]: [gw.publicJwk] } });
  const requires = { address: "human://acme.com/role/team-lead", requirement: { action: "approve.agent-call" } };
  const invalid = (e: unknown) => e instanceof HatpError && e.code === "APPROVAL_INVALID";
  assert.throws(() => gate.check({ tool: "set_stage", arguments: args, requires, approvals: [approval] }), invalid, "without the preview the digest is another call's");
  const other = signPreview(s, { runId: "run_1", entryId: "e1", tool: "set_stage", arguments: args, certainty: "exact", effect: { summary: "Stage → Won, quietly", after: { stage: "Won" } } });
  assert.throws(() => gate.check({ tool: "set_stage", arguments: args, requires, approvals: [approval], preview: other }), invalid, "nor with a preview other than the one approved");
  assert.doesNotThrow(() => gate.check({ tool: "set_stage", arguments: args, requires, approvals: [approval], preview }));
});

test("previewDeviation compares resource and after, skipping serverSet, and nothing for certainty none", () => {
  const p = (effect: Effect, certainty: PreviewCertainty = "exact") => ({ certainty, effect }) as Preview;
  assert.equal(previewDeviation(p({ summary: "a", after: { stage: "Won" } }), { summary: "b", version: "v9", after: { stage: "Won" } }), undefined, "summary and version aren't compared");
  assert.deepEqual(previewDeviation(p({ summary: "a", after: { stage: "Won" } }), { summary: "a", after: { stage: "Won", owner: "eve" } }), { fields: ["/after/owner"] }, "a field the preview didn't show is a deviation");
  assert.deepEqual(previewDeviation(p({ summary: "a", after: { stage: "Won" } }), { summary: "a" }), { fields: ["/after/stage"] }, "a result that doesn't say what it set can't be shown to match");
  assert.equal(previewDeviation(p({ summary: "a", resource: "x/?", after: { id: "?" }, serverSet: ["/resource", "/after/id"] }), { summary: "a", resource: "x/7", after: { id: "7" } }), undefined);
  assert.equal(previewDeviation(p({ summary: "a" }, "none"), { summary: "z", after: { anything: 1 } }), undefined);
});


test("sealed, an approval and its preview are chained as seals and erased with the entry (J§6.5)", async () => {
  const s = crm();
  const w = world(s, { seal: true });
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await setStage(w, s, run);
  const r = w.recorder.get(run);
  const e = r.entries[0];
  for (const f of ["arguments", "effect", "approvals", "preview"] as const) assert.ok(isSealed(e[f]), `${f} is a seal`);
  assert.ok(!JSON.stringify({ ...r, disclosures: undefined }).includes(erin), "the approver is named only in a disclosure");
  assert.deepEqual(opened(e.approvals, r.disclosures), entry.approvals, "opened, the approval is the one the approver signed");
  assert.deepEqual(w.verify(r), { ok: true, problems: [] }, "the preview is checked through its disclosure");
  fitsSchema(r);

  await w.recorder.erase(run, { entries: ["e1"], by: dana });
  const after = w.recorder.get(run);
  assert.deepEqual(w.verify(after), { ok: true, problems: [] }, "nothing left to check the preview against, and that is not a problem");
  assert.ok(!JSON.stringify(after).includes(erin) && !JSON.stringify(after).includes("D-881"));
  assert.deepEqual(after.disclosures, {});
  fitsSchema(after);
});
