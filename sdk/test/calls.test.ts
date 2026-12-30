// Live sessions (spec/hatp-calls.md, #48): dialling humans and agents, media per pair, hold, transfer, conference, a data
// channel, and the upgrade to a transaction, where what was said on the line approves nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { callLegs, createCallClient, createCallService, createCoordinator, createHumanGateway, createSigner, hashObject, HatpError, signObject, verifyCallRecord, verifyRecord } from "../src/index.ts";
import type { Ask, CallAnswer, CallRecord, CallServiceOptions, CallView, Media } from "../src/index.ts";
import { buildWorld, tripPlan } from "./fixtures.ts";

const BOT = "agent://acme.com/travel-bot", OPS = "agent://airline.example/ops", THIRD = "agent://hotels.example/desk";
const BOB = "human://acme.com/bob", CAROL = "human://acme.com/carol", ALICE = "human://acme.com/alice";
const voice: Media = { kind: "voice", protocol: "webrtc", description: { sdp: "v=0 caller" } };
const data: Media = { kind: "data" };
const code = (c: string, m?: RegExp) => (e: unknown) => e instanceof HatpError && e.code === c && (!m || m.test(e.message));

function setup(o: { ring?: Record<string, CallAnswer | "ignore">; passkeys?: string[]; service?: Partial<CallServiceOptions> } = {}) {
  const w = buildWorld({ passkeys: o.passkeys });
  const signer = createSigner("mcp://calls.acme.com/hatp");
  w.keyring.add(signer.publicJwk);
  const rang: string[] = [];
  const calls = createCallService({
    id: signer.id, signer, directory: w.directory, ringSeconds: 0.05,
    async ring(_invite, human, signal) {
      rang.push(human.id);
      const a = o.ring?.[human.id] ?? "ignore";
      if (a !== "ignore") return a;
      return new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
    },
    ...o.service,
  });
  const as = (party: string) => createCallClient((method, params) => calls.handle(method, params, { caller: party }));
  /** Polls until the call, as `party` sees it, satisfies `ok`. */
  const until = async (party: string, callId: string, ok: (v: CallView) => boolean): Promise<CallView> => {
    for (let i = 0; i < 200; i++) {
      const v = await as(party).status({ callId });
      if (ok(v)) return v;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`never happened: ${JSON.stringify(await as(party).status({ callId }))}`);
  };
  /** An agent that is listening picks up the next call. */
  const pickUp = async (agent: string, media?: Media[]) => {
    const [i] = (await as(agent).listen({})).invites;
    return (await as(agent).answer({ callId: i.callId, leg: i.leg, accept: true, media })) as CallView;
  };
  const record = async (party: string, callId: string) => {
    const r = await as(party).record({ callId });
    assert.deepEqual(verifyCallRecord(r, w.keyring), { ok: true, problems: [] });
    return r;
  };
  return { ...w, signer, calls, rang, as, until, pickUp, record };
}

test("two agents talk over the data channel; the record has digests, not content", async () => {
  const w = setup();
  await assert.rejects(w.as(BOT).listen({}).then(() => w.as(OPS).answer({ callId: "x", leg: "L2", accept: true })), code("CALL_UNKNOWN"));
  await w.as(OPS).listen({});
  const { callId } = await w.as(BOT).invite({ to: OPS, offer: [voice, data], purpose: "Rebook UA 1520" });
  const [invite] = (await w.as(OPS).listen({})).invites;
  assert.deepEqual([invite.from, invite.purpose], [BOT, "Rebook UA 1520"]);
  const v = await w.pickUp(OPS);
  assert.deepEqual(v.pairs, [{ a: "L1", b: "L2", media: ["data", "voice"] }], "agents prefer data to voice");
  await w.as(BOT).send({ callId, data: { secret: "seat 14C" } });
  await w.as(BOT).send({ callId, data: "second" });
  assert.deepEqual((await w.as(OPS).status({ callId })).messages, [{ seq: 0, from: "L1", data: { secret: "seat 14C" } }, { seq: 1, from: "L1", data: "second" }]);
  assert.deepEqual((await w.as(OPS).status({ callId, after: 0 })).messages.map((m) => m.seq), [1]);
  assert.deepEqual((await w.as(BOT).status({ callId })).messages, [], "not echoed to the sender");
  assert.equal((await w.as(OPS).bye({ callId })).state, "ended");
  assert.equal((await w.as(OPS).bye({ callId })).state, "ended", "twice is harmless");
  const r = await w.record(BOT, callId);
  assert.ok(!JSON.stringify(r).includes("14C") && !JSON.stringify(r).includes("sdp"));
  assert.equal(r.events.find((e) => e.type === "message")!.data.digest, hashObject({ secret: "seat 14C" }));
  await assert.rejects(w.as(BOT).send({ callId, data: 1 }), code("INVALID_STATE", /ended/));
});

test("dialling a role rings the best-placed human, then whoever covers, and never says who didn't answer", async () => {
  const w = setup({ ring: { [CAROL]: { accept: true, media: [voice] } } });
  const { callId } = await w.as(BOT).invite({ to: "human://acme.com/role/finance-approver", offer: [voice, data] });
  const v = await w.until(BOT, callId, (x) => x.state === "active");
  assert.deepEqual(w.rang, [ALICE, CAROL], "alice's delegate comes before bob");
  assert.deepEqual([v.legs[1].party, v.legs[1].media, v.pairs[0].media], [CAROL, ["voice"], ["voice"]]);
  assert.ok(!JSON.stringify([v, await w.record(BOT, callId)]).includes("alice"));
  await assert.rejects(w.as(BOT).send({ callId, data: 1 }), code("MEDIA_INCOMPATIBLE"));
  assert.deepEqual((await w.as(CAROL).status({ callId })).descriptions, { L1: [voice, data] }, "each side gets the other's session description");
});

test("nobody answers, declines, or can be reached: the call ends and says why", async () => {
  const end = async (w: ReturnType<typeof setup>, to: string, offer = [voice]) => { const { callId } = await w.as(BOT).invite({ to, offer }); return (await w.until(BOT, callId, (v) => v.state === "ended")).endedBecause; };
  assert.equal(await end(setup(), BOB), "no-answer");
  assert.equal(await end(setup({ ring: { [BOB]: { accept: false } } }), BOB), "declined");
  assert.equal(await end(setup({ ring: { [BOB]: { accept: true, media: [{ kind: "video" }] } } }), BOB), "incompatible-media");
  assert.equal(await end(setup(), OPS), "unreachable");
  assert.equal(await end(setup({ service: { async ring() { throw new Error("carrier down"); } } }), BOB), "unreachable");
});

test("a stranger can't see, join or act on a call, nor learn that it exists", async () => {
  const w = setup();
  await w.as(OPS).listen({});
  const { callId } = await w.as(BOT).invite({ to: OPS, offer: [data] });
  await w.pickUp(OPS);
  for (const m of ["status", "bye", "hold", "record"] as const) await assert.rejects(w.as(THIRD)[m]({ callId }), code("CALL_UNKNOWN"));
  await assert.rejects(w.as(THIRD).send({ callId, data: 1 }), code("CALL_UNKNOWN"));
  await assert.rejects(w.as(THIRD).answer({ callId, leg: "L2", accept: true }), code("CALL_UNKNOWN"));
  await assert.rejects(w.calls.handle("hatp/call/status", { callId }, {}), code("CALLER_UNTRUSTED"));
  await assert.rejects(w.calls.handle("hatp/call/constructor", { callId }, { caller: BOT }), code("NOT_SUPPORTED"));
});

test("hold keeps data back until the party resumes", async () => {
  const w = setup();
  await w.as(OPS).listen({});
  const { callId } = await w.as(BOT).invite({ to: OPS, offer: [data] });
  await w.pickUp(OPS);
  assert.equal((await w.as(OPS).hold({ callId })).legs[1].state, "held");
  await w.as(BOT).send({ callId, data: "while you were away" });
  assert.deepEqual((await w.as(OPS).status({ callId })).messages, []);
  await assert.rejects(w.as(OPS).send({ callId, data: 1 }), code("INVALID_STATE", /held/));
  assert.deepEqual((await w.as(OPS).resume({ callId })).messages.map((m) => m.data), ["while you were away"]);
  await assert.rejects(w.as(OPS).resume({ callId }), code("INVALID_STATE"));
});

test("transfer leaves only once the new party has answered; a conference negotiates each pair", async () => {
  const w = setup({ ring: { [BOB]: { accept: true, media: [voice] } } });
  await w.as(OPS).listen({});
  const { callId } = await w.as(BOT).invite({ to: OPS, offer: [voice, data] });
  await w.pickUp(OPS);
  await w.as(BOT).transfer({ callId, to: CAROL }); // never picks up
  await w.until(BOT, callId, (v) => v.legs[2].state === "unanswered");
  assert.equal((await w.as(BOT).status({ callId })).legs[0].state, "active", "the caller isn't left talking to nobody");

  await w.as(BOT).add({ callId, to: BOB });
  const conf = await w.until(BOT, callId, (v) => v.legs[3]?.state === "active");
  assert.deepEqual(conf.pairs.map((p) => p.media), [["data", "voice"], ["voice"], ["voice"]]);
  await assert.rejects(w.as(BOT).add({ callId, to: BOB }), code("INVALID_STATE", /already on/));

  await w.as(THIRD).listen({});
  await w.as(BOT).transfer({ callId, to: THIRD });
  await w.pickUp(THIRD);
  const v = await w.as(OPS).status({ callId });
  assert.deepEqual(v.legs.map((l) => l.state), ["left", "active", "unanswered", "active", "active"]);
  await assert.rejects(w.as(BOT).send({ callId, data: 1 }), code("INVALID_STATE", /left/));
  await w.record(BOT, callId);
});

test("limits: parties, open calls, message size, time", async () => {
  const w = setup({ service: { maxParties: 2, maxCallsPerCaller: 2, maxSeconds: 0.06, ringSeconds: 30 } });
  await w.as(OPS).listen({});
  const { callId } = await w.as(BOT).invite({ to: OPS, offer: [data] });
  await assert.rejects(w.as(BOT).add({ callId, to: THIRD }), code("INVALID_STATE", /full/));
  for (const bad of [{ to: BOT, offer: [data] }, { to: OPS, offer: [] }, { to: OPS, offer: [{ kind: "smell" }] }, { to: "mailto:x", offer: [data] }]) await assert.rejects(w.as(BOT).invite(bad as { to: string; offer: Media[] }), code("PLAN_INVALID"));
  await w.as(BOT).invite({ to: BOB, offer: [voice] });
  await assert.rejects(w.as(BOT).invite({ to: BOB, offer: [voice] }), code("INVALID_STATE", /too many/));
  await w.pickUp(OPS);
  await assert.rejects(w.as(BOT).send({ callId, data: "x".repeat(70_000) }), code("PLAN_INVALID", /larger/));
  assert.equal((await w.until(OPS, callId, (v) => v.state === "ended")).endedBecause, "time-limit");
});

test("hanging up while someone rings stops the ringing", async () => {
  let stopped = false;
  const w = setup({ service: { ringSeconds: 30, ring: (_i, _h, signal) => new Promise((_r, reject) => signal.addEventListener("abort", () => { stopped = true; reject(new Error("stopped")); })) } });
  const { callId } = await w.as(BOT).invite({ to: BOB, offer: [voice] });
  await w.as(BOT).bye({ callId });
  assert.ok(stopped);
  assert.deepEqual((await w.record(BOT, callId)).events.map((e) => e.type), ["started", "invited", "left", "unanswered", "ended"]);
});

test("a yes on the line approves nothing: the upgrade asks the human for a passkey, and ties the plan to the call", async () => {
  const w = setup({ passkeys: ["bob"] });
  const asks: Ask[] = [];
  let sign = true;
  const gateway = createHumanGateway({
    id: w.gateway.id, signer: w.gatewaySigner, directory: w.directory, msPerSecond: 10,
    channel: { async deliver(ask, human) { asks.push(ask); return { decision: "approve", method: "voice", ...(sign ? { webauthn: w.authenticators.get(human.id)!.assert(ask.challenges.approve) } : {}) }; } },
  });
  const all = [w.airline, w.hotel, w.calendar, w.payments, gateway];
  const cs = createSigner("agent://acme.com/coordinator", "agent://acme.com/coordinator#key-2");
  w.keyring.add(cs.publicJwk);
  const coordinator = createCoordinator({ id: cs.id, signer: cs, participants: (id) => all.find((p) => p.id === id), gateways: { "acme.com": gateway.id }, keyring: w.keyring, cards: w.directory });
  const records: Awaited<ReturnType<typeof coordinator.run>>[] = [];
  const s = setup({ service: { directory: w.directory, ring: async () => ({ accept: true }), coordinator: { run: async (p) => { const r = await coordinator.run(p); records.push(r); return r; } } } });
  const { callId } = await s.as(BOT).invite({ to: BOB, offer: [voice] });
  await s.until(BOT, callId, (v) => v.state === "active");

  const plan = (o = {}) => tripPlan({}, { address: BOB, assurance: "human-signed", ...o });
  await assert.rejects(s.as(BOT).upgrade({ callId, plan: plan({ assurance: undefined }) }), code("PLAN_INVALID", /human-signed/));
  await assert.rejects(s.as(BOT).upgrade({ callId, plan: plan({ address: CAROL }) }), code("PLAN_INVALID", /on this call/));
  await assert.rejects(s.as(BOT).upgrade({ callId, plan: { ...plan(), initiator: OPS } }), code("CALLER_UNTRUSTED"));
  await assert.rejects(s.as(BOT).upgrade({ callId, plan: { ...plan(), onBehalfOf: "human://rival.example/ceo" } }), code("CALLER_UNTRUSTED", /on behalf of/));
  await assert.rejects(s.as(BOT).upgrade({ callId, plan: { ...plan(), fromCall: "call_other" } }), code("PLAN_INVALID", /another call/));
  assert.equal(asks.length, 0);

  const p = plan();
  await s.as(BOT).upgrade({ callId, plan: p });
  await s.as(BOT).upgrade({ callId, plan: p }); // the same again starts nothing
  const v = await s.until(BOT, callId, (x) => !!x.transactions[0]?.state);
  assert.deepEqual(v.transactions, [{ txnId: p.txnId, state: "COMMITTED" }]);
  assert.equal(records.length, 1);
  assert.deepEqual([records[0].plan.fromCall, asks[0].summary.fromCall, records[0].approvals[0].authentication.assurance], [callId, callId, "human-signed"]);
  assert.deepEqual(verifyRecord(records[0], w.keyring, { cards: w.directory }), { ok: true, problems: [] });

  sign = false; // the channel only heard a yes
  const q = plan();
  await s.as(BOT).upgrade({ callId, plan: q });
  assert.equal((await s.until(BOT, callId, (x) => !!x.transactions[1]?.state)).transactions[1].state, "ABORTED");
  await s.record(BOT, callId);
});

test("a Call Record that was edited, cut or invented doesn't verify", async () => {
  const w = setup();
  await w.as(OPS).listen({});
  const { callId } = await w.as(BOT).invite({ to: OPS, offer: [data] });
  await w.pickUp(OPS);
  await w.as(BOT).bye({ callId });
  const good = await w.record(BOT, callId);
  const forge = (change: (r: CallRecord) => void) => {
    const r = structuredClone(good);
    change(r);
    let prev = "sha256:genesis";
    r.events = r.events.map((e) => { const n = { ...e, prevHash: prev }; prev = hashObject(n); return n; });
    return verifyCallRecord(signObject({ ...r, signature: undefined }, w.signer), w.keyring).problems;
  };
  assert.deepEqual(verifyCallRecord({ ...good, callId: "call_x" }, w.keyring).problems, ["record signature invalid"]);
  assert.match(forge((r) => { r.events.splice(2, 1); })[0], /seq/);
  assert.match(forge((r) => { r.events.splice(2, 1); r.events.forEach((e, i) => { e.seq = i; }); }).join(), /not on the line/);
  assert.equal(callLegs(good.events).endedBecause, "hung-up");
});
