// Trust, plan submission and calls over MCP (spec §4.6, §7.8, spec/hatp-calls.md): the same guard and services as the
// A2A binding, with the caller proof in each request's _meta.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { createCallClient, createCallService, createCoordinator, createCoordinatorService, createResourceParticipant, createSigner, createTrustGuard, HatpError, KeyRing, newTxnId, planDigest, verifyRecord } from "hatp-protocol";
import type { CallView, OrgDiscovery, Plan, Signer, TxnProgress } from "hatp-protocol";
import { mcpParticipant, mcpRequester, serveHatp } from "../src/index.ts";
import type { HatpCapability, ServeHatpOptions } from "../src/index.ts";

const ID = "mcp://crm.acme.com/hatp";
const untrusted = (e: unknown) => e instanceof HatpError && e.code === "CALLER_UNTRUSTED";
const discover = (...agents: { signer: Signer; roles: ("coordinator" | "initiator")[] }[]) => async (org: string): Promise<OrgDiscovery> =>
  ({ hatp: "0.1", org, issuers: [], agents: agents.filter((a) => a.signer.id.startsWith(`agent://${org}/`)).map((a) => ({ id: a.signer.id, roles: a.roles, keys: [a.signer.publicJwk] })) });

async function serve(participant: Parameters<typeof serveHatp>[1], capability: HatpCapability, options: ServeHatpOptions) {
  const server = new Server({ name: "s", version: "0.0.0" });
  serveHatp(server, participant, capability, options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "c", version: "0.0.0" });
  await client.connect(a);
  return client;
}

function crm() {
  const signer = createSigner(ID);
  const effects: string[] = [];
  const participant = createResourceParticipant({ id: ID, signer, operations: { update_deal: { tier: "compensate", async prepare() { return { ok: true }; }, async commit() { effects.push("updated"); return { compensationToken: "t" }; }, async compensate() {} } } });
  const plan = (initiator = "agent://partner.example/bot"): Plan => ({ hatp: "0.1", txnId: newTxnId(), initiator, deadline: new Date(Date.now() + 60_000).toISOString(), branches: [{ branchId: "deal", participant: ID, tier: "compensate", operation: { tool: "update_deal", arguments: { deal: "D-1" } } }] });
  return { signer, effects, participant, plan, capability: { version: "0.1", roles: ["participant"], operations: { update_deal: { tier: "compensate" } }, keys: [signer.publicJwk] } satisfies HatpCapability };
}

test("a guarded MCP server serves only coordinators their organisation vouches for", async () => {
  const w = crm();
  const partner = createSigner("agent://partner.example/coordinator");
  const client = await serve(w.participant, w.capability, { trust: createTrustGuard({ self: ID, partners: { "partner.example": {} }, discover: discover({ signer: partner, roles: ["coordinator"] }) }) });
  const keyring = new KeyRing().add(partner.publicJwk);
  const run = (signer?: Signer) => {
    const remote = mcpParticipant(ID, client, { keyring, signer });
    return createCoordinator({ id: partner.id, signer: partner, participants: () => remote, keyring }).run(w.plan());
  };
  const refused = await run();
  assert.equal(refused.state, "ABORTED");
  assert.equal(refused.events.find((e) => e.type === "voted")!.data.code, "CALLER_UNTRUSTED");
  assert.equal((await run(createSigner(partner.id))).state, "ABORTED", "the right name with the wrong key");
  assert.deepEqual(w.effects, []);
  const record = await run(partner);
  assert.equal(record.state, "COMMITTED");
  assert.deepEqual(verifyRecord(record, keyring), { ok: true, problems: [] });

  const plan = w.plan();
  await assert.rejects(mcpParticipant(ID, client).prepare({ txnId: plan.txnId, branchId: "deal", planDigest: planDigest(plan), plan, leaseSeconds: 60 }), untrusted);
});

test("a plan submitted over MCP runs, and status tells branches and transactions apart", async () => {
  const w = crm();
  const bot = createSigner("agent://partner.example/bot");
  const coordinator = createSigner("agent://acme.com/coordinator");
  const inner = createCoordinator({ id: coordinator.id, signer: coordinator, participants: () => w.participant });
  const client = await serve(undefined, { version: "0.1", roles: ["coordinator"], keys: [coordinator.publicJwk] }, {
    coordinator: createCoordinatorService({ coordinator: inner }), trust: createTrustGuard({ self: coordinator.id, partners: { "partner.example": {} }, discover: discover({ signer: bot, roles: ["initiator"] }) }),
  });
  const send = mcpRequester(coordinator.id, client, { signer: bot });
  const plan = w.plan();
  let p = await send<TxnProgress>("hatp/txn/begin", { plan });
  for (let i = 0; i < 100 && !p.record; i++) { await new Promise((r) => setTimeout(r, 5)); p = await send<TxnProgress>("hatp/txn/status", { txnId: plan.txnId }); }
  assert.equal(p.record?.state, "COMMITTED");
  await assert.rejects(send("hatp/txn/status", { txnId: plan.txnId, branchId: "deal" }), untrusted, "an initiator is not a coordinator");
  await assert.rejects(mcpRequester(coordinator.id, client)("hatp/txn/begin", { plan }), untrusted);
});

test("agents of two organisations hold a call over MCP; a server that can't tell callers apart won't serve them", async () => {
  const signer = createSigner("mcp://calls.acme.com/hatp");
  const a = createSigner("agent://acme.com/bot"), b = createSigner("agent://partner.example/bot");
  const calls = createCallService({ id: signer.id, signer });
  const capability: HatpCapability = { version: "0.1", roles: ["calls"], keys: [signer.publicJwk] };
  const client = await serve(undefined, capability, { calls, trust: createTrustGuard({ self: signer.id, partners: { "acme.com": {}, "partner.example": {} }, discover: discover({ signer: a, roles: [] }, { signer: b, roles: [] }) }) });
  const A = createCallClient(mcpRequester(signer.id, client, { signer: a })), B = createCallClient(mcpRequester(signer.id, client, { signer: b }));
  await B.listen({});
  const { callId } = await A.invite({ to: b.id, offer: [{ kind: "data" }] });
  const [invite] = (await B.listen({})).invites;
  assert.equal(((await B.answer({ callId, leg: invite.leg, accept: true })) as CallView).state, "active");
  await A.send({ callId, data: { hello: "partner" } });
  assert.deepEqual((await B.status({ callId })).messages, [{ seq: 0, from: "L1", data: { hello: "partner" } }]);
  await assert.rejects(serve(undefined, capability, { calls }), /need to know who is calling/);
});
