// The A2A binding (spec/hatp-a2a-v1.md, #49) over real HTTP: a coordinator in one organisation with a Human Gateway in
// another, and an initiator submitting a plan to a coordinator that isn't its own.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  A2A_EXTENSION, A2A_PROOF_HEADER, a2aCoordinator, a2aListener, a2aParticipant, connectA2A, createA2AService, createCoordinator, createCoordinatorService, createHumanGateway, createResourceParticipant,
  createSigner, createTrustGuard, HatpError, KeyRing, planDigest, signRequest, verifyRecord,
} from "../src/index.ts";
import type { A2AServiceOptions, Ask, OrgDiscovery, Participant, Plan, Signer } from "../src/index.ts";
import { buildWorld, tripPlan } from "./fixtures.ts";

const GATEWAY = "mcp://gateway.acme.com/hatp";
const code = (c: string, m?: RegExp) => (e: unknown) => e instanceof HatpError && e.code === c && (!m || m.test(e.message));

/** The discovery documents both sides would fetch, by domain. */
function documents(agents: { signer: Signer; roles: ("coordinator" | "initiator")[] }[]) {
  const docs: Record<string, OrgDiscovery> = {};
  for (const { signer, roles } of agents) {
    const org = signer.id.split("/")[2];
    docs[org] ??= { hatp: "0.1", org, issuers: [], agents: [] };
    docs[org].agents!.push({ id: signer.id, roles, keys: [signer.publicJwk] });
  }
  return async (org: string) => { if (!docs[org]) throw new Error("not found"); return docs[org]; };
}

/** Listens on a free port and serves what `make` builds for that URL. */
async function listen(t: TestContext, make: (url: string) => Omit<A2AServiceOptions, "url">) {
  let handler: ReturnType<typeof a2aListener> = () => {};
  const server = createServer((req, res) => handler(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}/a2a`;
  const service = createA2AService({ ...make(url), url });
  handler = a2aListener(service);
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url, card: `http://127.0.0.1:${port}/.well-known/agent-card.json`, service };
}

function gatewayWorld(t: TestContext) {
  const w = buildWorld();
  const travel = createSigner("agent://travel.example/coordinator");
  const asks: Ask[] = [];
  let polled = () => {};
  const firstPoll = new Promise<void>((r) => { polled = r; }); // the human decides only once the coordinator has had to ask again
  const gateway = createHumanGateway({
    id: GATEWAY, signer: w.gatewaySigner, directory: w.directory, pending: { afterMs: 0, pollAfterSeconds: 0.02 },
    channel: { async deliver(ask) { asks.push(ask); await firstPoll; return { decision: "approve", method: "test" }; } },
  });
  const discover = documents([{ signer: travel, roles: ["coordinator"] }]);
  const serve = () => listen(t, () => ({ id: GATEWAY, keys: [w.gatewaySigner.publicJwk], participant: { ...gateway, status: (r) => { polled(); return gateway.status!(r); } }, participantRole: "human-gateway", directory: w.directory, trust: createTrustGuard({ self: GATEWAY, partners: { "travel.example": { maxAmounts: [{ value: 5000, currency: "USD" }] } }, discover }) }));
  return { ...w, gateway, travel, asks, serve };
}

test("a coordinator in one organisation gets a signed approval from a human in another, over A2A", async (t) => {
  const w = gatewayWorld(t);
  const { card } = await w.serve();
  const keyring = new KeyRing().add(...w.keyring.list(), w.travel.publicJwk);
  const peer = await connectA2A(GATEWAY, card, { signer: w.travel, keys: [w.gatewaySigner.publicJwk], keyring });
  assert.deepEqual(peer.roles, ["human-gateway", "directory"]);
  const remote = a2aParticipant(peer);
  const local: Participant[] = [w.airline, w.hotel, w.calendar, w.payments];
  const coordinator = createCoordinator({ id: w.travel.id, signer: w.travel, participants: (id) => [...local, remote].find((p) => p.id === id), gateways: { "acme.com": GATEWAY }, keyring });
  const record = await coordinator.run(tripPlan());
  assert.equal(record.state, "COMMITTED");
  assert.ok(record.events.some((e) => e.type === "pending"), "HTTP never waits for the human");
  assert.deepEqual(verifyRecord(record, keyring), { ok: true, problems: [] });

  // The approver sees which organisation is really asking, and which names are only its word. So does the record.
  assert.deepEqual(w.asks[0].summary.coordinator, { id: w.travel.id, org: "travel.example", unverified: ["initiator", "onBehalfOf"] });
  const votes = record.receipts.filter((r) => r.branchId === "approval:finance" && r.phase === "prepare" && r.outcome === "yes");
  assert.equal(votes[0].detail!.coordinator, w.travel.id);

  const found = await peer.request<{ candidates: unknown[] }>("hatp/directory/resolve", { address: "human://acme.com/role/finance-approver" });
  assert.equal(found.candidates.length, 5);
});

test("a stranger, an unsigned request and an over-limit plan reach nobody", async (t) => {
  const w = gatewayWorld(t);
  const { card, url } = await w.serve();
  const stranger = a2aParticipant(await connectA2A(GATEWAY, card, { signer: createSigner("agent://evil.example/bot") }));
  const req = (plan: Plan) => ({ txnId: plan.txnId, branchId: "approval:finance", planDigest: planDigest(plan), plan, leaseSeconds: 60 });
  await assert.rejects(stranger.prepare(req(tripPlan())), code("CALLER_UNTRUSTED"));
  const own = a2aParticipant(await connectA2A(GATEWAY, card, { signer: w.travel }));
  const big = tripPlan();
  big.branches[0].amount = { value: 50_000, currency: "USD" };
  await assert.rejects(own.prepare(req(big)), code("AUTHORITY_INSUFFICIENT"));

  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0", "a2a-extensions": A2A_EXTENSION, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    return r.status === 200 ? (await r.json()) as { error?: { code: number }; result?: { message: { parts: { data: { hatp: { error?: { code: string } } } }[] } } } : { status: r.status };
  };
  const send = (hatp: unknown) => ({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "1", role: "ROLE_USER", parts: [{ data: { hatp } }] } } });
  const unsigned = await post(send({ method: "hatp/txn/prepare", params: req(tripPlan()) }));
  assert.equal("result" in unsigned && unsigned.result!.message.parts[0].data.hatp.error!.code, "CALLER_UNTRUSTED");
  const rpcCode = async (...a: Parameters<typeof post>) => { const r = await post(...a); return "error" in r ? r.error!.code : r; };
  assert.equal(await rpcCode(send({}), { "a2a-version": "0.3" }), -32009);
  assert.equal(await rpcCode(send({}), { "a2a-extensions": "" }), -32008);
  assert.equal(await rpcCode(send({})), -32602);
  assert.equal(await rpcCode("{nope"), -32700);
  assert.equal(await rpcCode({ jsonrpc: "2.0", id: 1, method: "SubscribeToTask" }), -32004);
  assert.equal(await rpcCode({ jsonrpc: "2.0", id: 1, method: "message/send" }), -32601);
  assert.deepEqual(await post("x".repeat(1024 * 1024 + 1)), { status: 413 });
  assert.equal(w.asks.length, 0);
});

test("a card that answers as someone else, or a peer without the pinned key, is caught", async (t) => {
  const w = gatewayWorld(t);
  const { card } = await w.serve();
  await assert.rejects(connectA2A("mcp://other.example/hatp", card, { signer: w.travel }), code("INVALID_STATE", /answers as/));
  await assert.rejects(connectA2A(GATEWAY, "http://gateway.acme.com/card", { signer: w.travel }), code("NOT_SUPPORTED", /https/));
  // The domain says the gateway has another key: what this one signs doesn't count, though its card vouches for itself.
  const keyring = new KeyRing().add(...w.keyring.list().filter((k) => !k.kid.startsWith(GATEWAY)), w.travel.publicJwk);
  const remote = a2aParticipant(await connectA2A(GATEWAY, card, { signer: w.travel, keys: [createSigner(GATEWAY).publicJwk], keyring }));
  const local: Participant[] = [w.airline, w.hotel, w.calendar, w.payments];
  const coordinator = createCoordinator({ id: w.travel.id, signer: w.travel, participants: (id) => [...local, remote].find((p) => p.id === id), gateways: { "acme.com": GATEWAY }, keyring });
  await assert.rejects(coordinator.run(tripPlan()), code("INVALID_STATE", /failed verification/));
  assert.deepEqual(w.effects.filter((e) => /charged|ticketed/.test(e)), []);
});

test("a final step refused at the door on a retry stays in doubt: the first attempt may have run", async (t) => {
  const signer = createSigner("mcp://payments.example/hatp");
  const travel = createSigner("agent://travel.example/coordinator");
  let charged = 0;
  const payments = createResourceParticipant({ id: signer.id, signer, operations: { charge_card: { tier: "final", async prepare() { return { ok: true }; }, async commit() { charged++; return {}; } } } });
  const real = createTrustGuard({ self: signer.id, partners: { "travel.example": {} }, discover: documents([{ signer: travel, roles: ["coordinator"] }]) });
  let commits = 0;
  const { card } = await listen(t, () => ({
    id: signer.id, keys: [signer.publicJwk],
    // The first commit runs and its answer is lost; then the caller's document can't be fetched for a while.
    participant: { ...payments, commit: async (r) => { await payments.commit(r); if (commits === 1) throw new Error("connection reset"); return payments.commit(r); } },
    trust: { self: signer.id, admit: async (m, p, proof) => { if (m === "hatp/txn/commit" && ++commits === 2) throw new HatpError("CALLER_UNTRUSTED", "could not get travel.example's discovery document"); return real.admit(m, p, proof); } },
  }));
  const keyring = new KeyRing().add(travel.publicJwk);
  const remote = a2aParticipant(await connectA2A(signer.id, card, { signer: travel, keyring }));
  const coordinator = createCoordinator({ id: travel.id, signer: travel, participants: (id) => (id === remote.id ? remote : undefined), keyring, inDoubtRetryMs: 5 });
  const plan: Plan = { ...tripPlan({ approvals: [] }), branches: [{ branchId: "charge", participant: signer.id, tier: "final", operation: { tool: "charge_card", arguments: {} } }] };
  const record = await coordinator.run(plan);
  assert.equal(record.state, "COMMITTED", "not rolled back on a refusal that proves nothing");
  assert.equal(charged, 1);
  assert.deepEqual(record.events.map((e) => e.type).filter((x) => /doubt|resolved/.test(x)), ["in-doubt", "in-doubt-retry", "resolved"]);
});

test("an initiator submits a plan to another organisation's coordinator, and follows it to the signed record", async (t) => {
  const w = buildWorld();
  const COORDINATOR = "agent://broker.example/coordinator";
  const broker = createSigner(COORDINATOR);
  const bot = createSigner("agent://acme.com/travel-bot");
  const other = createSigner("agent://acme.com/other-bot");
  const keyring = new KeyRing().add(...w.keyring.list(), broker.publicJwk);
  const all: Participant[] = [w.airline, w.hotel, w.calendar, w.payments, w.gateway];
  let runs = 0;
  const inner = createCoordinator({ id: COORDINATOR, signer: broker, participants: (id) => all.find((p) => p.id === id), gateways: { "acme.com": GATEWAY }, keyring });
  const { card, url } = await listen(t, () => ({
    id: COORDINATOR, keys: [broker.publicJwk], coordinator: createCoordinatorService({ coordinator: { run: (p) => { runs++; return inner.run(p); } } }),
    trust: createTrustGuard({ self: COORDINATOR, partners: { "acme.com": {} }, discover: documents([{ signer: bot, roles: ["initiator"] }, { signer: other, roles: ["initiator"] }]) }),
  }));
  const mine = a2aCoordinator(await connectA2A(COORDINATOR, card, { signer: bot }));
  const plan = tripPlan();
  const first = await mine.begin(plan);
  assert.deepEqual([first.txnId, first.planDigest], [plan.txnId, planDigest(plan)]);
  const done = await mine.run(plan, { pollMs: 10 }); // the same begin again starts nothing new
  assert.equal(done.state, "COMMITTED");
  assert.equal(runs, 1);
  assert.deepEqual(verifyRecord(done.record!, keyring), { ok: true, problems: [] });

  await assert.rejects(mine.begin({ ...plan, purpose: "something else" }), code("INVALID_STATE"));
  await assert.rejects(mine.begin(tripPlan({ initiator: "agent://acme.com/other-bot" })), code("CALLER_UNTRUSTED", /initiator/));
  await assert.rejects(mine.begin(tripPlan({ onBehalfOf: "human://rival.example/ceo" })), code("CALLER_UNTRUSTED", /on behalf of/));
  await assert.rejects(mine.begin(tripPlan({ branches: [] })), code("PLAN_INVALID"));
  const theirs = a2aCoordinator(await connectA2A(COORDINATOR, card, { signer: other }));
  await assert.rejects(theirs.status(plan.txnId), code("TXN_UNKNOWN"));

  // As any A2A client would see it: a task whose artifact is the record, for its owner only.
  const headers = { "content-type": "application/json", "a2a-version": "1.0", "a2a-extensions": A2A_EXTENSION };
  const params = { plan };
  const sent = await (await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "1", role: "ROLE_USER", parts: [{ data: { hatp: { method: "hatp/txn/begin", params, proof: signRequest(bot, { method: "hatp/txn/begin", params, audience: COORDINATOR }) } } }] } } }) })).json() as { result: { task: { id: string } } };
  const get = async (signer?: Signer) => {
    const p = { id: sent.result.task.id };
    const proof = signer && Buffer.from(JSON.stringify(signRequest(signer, { method: "GetTask", params: p, audience: COORDINATOR }))).toString("base64url");
    return (await fetch(url, { method: "POST", headers: { ...headers, ...(proof ? { [A2A_PROOF_HEADER]: proof } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "GetTask", params: p }) })).json() as Promise<{ result?: { status: { state: string }; artifacts: { artifactId: string }[] }; error?: { code: number } }>;
  };
  const task = (await get(bot)).result!;
  assert.deepEqual([task.status.state, task.artifacts[0].artifactId], ["TASK_STATE_COMPLETED", "record"]);
  assert.equal((await get(other)).error!.code, -32001);
  assert.equal((await get()).error!.code, -32001);
});
