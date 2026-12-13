// Spending caps and reversals (spec/hatp-journal.md J§7, #124): a reversal never frees room under perRun. Under
// perPeriod it may, by policy, and then only for what the participant says came back, netted at the charge's time.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { callDigest, createRecorder, createSigner, executeReceipt, KeyRing, readRecorderLog, RecorderFileLog, signObject, verifyRunRecord } from "../src/index.ts";
import type { AskApproveRequest, AutonomyPolicy, JournalServer, Money, Receipt } from "../src/index.ts";

const dana = "human://acme.com/dana";
const agent = "agent://acme.com/sales-bot";
const usd = (value: number) => ({ value, currency: "USD" });
const day = 86_400_000;

/** A payments server whose refunds return what `back` says (undefined: the receipt names no amount). */
function payments(back: (charged: Money) => Money | undefined) {
  const signer = createSigner("mcp://payments.acme.com/hatp");
  const charged = new Map<string, Money>();
  const received: number[] = [];
  const s: JournalServer & { received: number[]; signer: typeof signer } = {
    id: signer.id, signer, received,
    undo: { charge_order: { kind: "compensate", windowSeconds: 30 * 86400 } },
    amountFrom: { charge_order: "/amount" },
    async call({ tool, arguments: args, journal }) {
      const amount = args.amount as Money;
      received.push(amount.value);
      charged.set(journal.entryId, amount);
      return { result: { ok: true }, journal: {
        entryId: journal.entryId,
        undo: { kind: "compensate", undoBy: new Date(Date.now() + 30 * day).toISOString() },
        compensationToken: `ctk_${journal.entryId}`,
        effect: { summary: `Charged ${amount.value} ${amount.currency}`, resource: `pay://acme/charge/${journal.runId}/${journal.entryId}`, version: "v1", uses: [] },
        receipt: executeReceipt(signer, { runId: journal.runId, entryId: journal.entryId, callDigest: callDigest({ runId: journal.runId, entryId: journal.entryId, tool, arguments: args }) }),
      } };
    },
    async compensate(req) {
      const returned = back(charged.get(req.branchId)!);
      return { receipt: signObject<Receipt>({ type: "hatp.receipt", txnId: req.txnId, branchId: req.branchId, planDigest: req.planDigest, phase: "compensate", outcome: "reversed", detail: { effect: { summary: "Refunded", versionBefore: "v1", version: "v2", sideEffects: [], ...(returned ? { returned } : {}) } }, issuedAt: new Date().toISOString(), issuer: signer.id }, signer) };
    },
  };
  return s;
}

function world(o: { creditReturned?: boolean; back?: (m: Money) => Money | undefined; perRun?: Money; log?: string; pay?: ReturnType<typeof payments> } = {}) {
  let t = Date.parse("2026-12-01T09:00:00Z");
  const pay = o.pay ?? payments(o.back ?? ((m) => m));
  const asks: AskApproveRequest[] = [];
  const gateway = { askApprove: async (req: AskApproveRequest) => { asks.push(req); return { decision: "reject" as const, approvals: [] }; } };
  const policy: AutonomyPolicy = {
    compensate: "allow", unknown: "block", none: "block", compensateViaUi: "block", approver: "human://acme.com/role/team-lead",
    spend: { perPeriod: { ...usd(800), periodSeconds: 86400 }, ...(o.perRun ? { perRun: o.perRun } : {}), ...(o.creditReturned ? { creditReturned: true } : {}) },
  };
  const signer = createSigner("mcp://recorder.acme.com/hatp");
  const boot = () => createRecorder({
    id: signer.id, signer, servers: (id) => (id === pay.id ? pay : undefined), keyring: new KeyRing().add(pay.signer.publicJwk),
    autonomy: { policy, gateway }, reversal: { approver: "human://acme.com/role/team-lead", selfApprove: true, retries: 0 },
    log: o.log ? new RecorderFileLog(o.log) : undefined, now: () => t,
  });
  const recorder = boot();
  const charge = (r: typeof recorder, run: string, v: number) => r.call(run, { participant: pay.id, tool: "charge_order", arguments: { amount: usd(v) } });
  const verify = (r: ReturnType<typeof recorder.get>) => verifyRunRecord(r, { recorderKeys: [signer.publicJwk], keyring: new KeyRing().add(pay.signer.publicJwk) });
  return { recorder, boot, pay, asks, charge, verify, advance: (ms: number) => { t += ms; } };
}

test("by default a reversal frees nothing: the cap bounds what was moved", async () => {
  const w = world();
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await w.charge(w.recorder, run, 800);
  const r = await w.recorder.reverse(run, { scope: { entries: [entry.entryId] }, requestedBy: dana });
  assert.equal(r.state, "COMMITTED");
  await assert.rejects(w.charge(w.recorder, w.recorder.startRun({ agent, onBehalfOf: dana }), 1));
  assert.equal(w.asks.length, 1, "800 moved within the day, whatever came back");
  const record = w.recorder.get(run);
  const ev = record.events.at(-1);
  assert.deepEqual(ev?.type === "reversal" ? ev.returned : undefined, { e1: usd(800) }, "what came back is chained all the same");
  assert.deepEqual(record.spend, { perRun: [usd(800)], returned: [usd(800)] });
});

test("with creditReturned, only what came back is freed, netted at the charge's time; perRun never", async () => {
  const w = world({ creditReturned: true, back: (m) => ({ ...m, value: m.value - 50 }), perRun: usd(800) });
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await w.charge(w.recorder, run, 800);
  w.advance(day / 2);
  await w.recorder.reverse(run, { scope: { entries: [entry.entryId] }, requestedBy: dana });

  // The run's own total stays 800: another charge in it is asked, however much came back.
  await assert.rejects(w.charge(w.recorder, run, 1));
  assert.equal(w.asks.length, 1);
  assert.match(w.recorder.get(run).entries.at(-1)?.reason ?? "", /run total 801 USD would pass the cap of 800/);

  // Another run: 750 of the 800 came back, so the day's net total is 50 and 750 more fits.
  const run2 = w.recorder.startRun({ agent, onBehalfOf: dana });
  await w.charge(w.recorder, run2, 750);
  await assert.rejects(w.charge(w.recorder, run2, 1));
  assert.equal(w.asks.length, 2);
  assert.match(w.recorder.get(run2).entries.at(-1)?.reason ?? "", /86400s total 801 USD/);

  // The first charge leaves the window, and its credit with it: 750 stays counted, not 750 + 750.
  w.advance(day / 2 + 1000);
  const run3 = w.recorder.startRun({ agent, onBehalfOf: dana });
  await w.charge(w.recorder, run3, 50);
  await assert.rejects(w.charge(w.recorder, run3, 1));
  assert.match(w.recorder.get(run3).entries.at(-1)?.reason ?? "", /86400s total 801 USD/);
  assert.deepEqual(w.pay.received, [800, 750, 50], "1,600 moved, 750 returned: never more than 800 net in any day");
  assert.deepEqual(w.verify(w.recorder.get(run)), { ok: true, problems: [] });
});

test("nothing is freed for a receipt that names no amount, or more than was charged, or another currency", async () => {
  for (const back of [() => undefined, (m: Money) => ({ ...m, value: m.value * 10 }), (m: Money) => ({ ...m, currency: "EUR" })]) {
    const w = world({ creditReturned: true, back });
    const run = w.recorder.startRun({ agent, onBehalfOf: dana });
    const { entry } = await w.charge(w.recorder, run, 400);
    await w.recorder.reverse(run, { scope: { entries: [entry.entryId] }, requestedBy: dana });
    const run2 = w.recorder.startRun({ agent, onBehalfOf: dana });
    const over = back(usd(400))?.value === 4000;
    // Ten times the charge back frees the charge, no more: 400 + 800 is still asked.
    await (over ? w.charge(w.recorder, run2, 800) : assert.rejects(w.charge(w.recorder, run2, 401)));
    if (over) await assert.rejects(w.charge(w.recorder, run2, 1));
    assert.equal(w.asks.length, 1);
  }
});

test("a restarted Recorder rebuilds the period total, credits included, from its log", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "hatp-spend-")), "recorder.jsonl");
  const w = world({ creditReturned: true, back: (m) => ({ ...m, value: 300 }), log: path });
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await w.charge(w.recorder, run, 800);
  await w.recorder.reverse(run, { scope: { entries: [entry.entryId] }, requestedBy: dana });
  await w.recorder.closeRun(run);

  const after = w.boot();
  await after.recover(readRecorderLog(path));
  const run2 = after.startRun({ agent, onBehalfOf: dana });
  await w.charge(after, run2, 300);
  await assert.rejects(w.charge(after, run2, 1), "800 − 300 + 300: the cap is reached, as before the restart");
  assert.equal(w.asks.length, 1);
});
