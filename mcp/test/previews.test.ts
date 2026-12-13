// Effect previews over MCP (spec/hatp-journal.md J§7.1, #62): hatp/journal/preview, a gated and journaled tool that
// checks the approval against the preview the call carries back, and PREVIEW_STALE when the record moved.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createApprovalGate, createHumanGateway, createRecorder, createSigner, Directory, HatpError, KeyRing, signCard, verifyRunRecord } from "hatp-protocol";
import type { ActionAsk, HumanChannel, JournalServer } from "hatp-protocol";
import { z } from "zod";
import { gateTools, hatpCapabilityOf, journalTools, mcpJournalServer } from "../src/index.ts";

const dana = "human://acme.com/dana";
const agent = "agent://acme.com/sales-bot";
const crmId = "mcp://crm.acme.com/hatp";

async function connect(server: McpServer, clientId = "recorder") {
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: clientId, version: "0.0.0" });
  await client.connect(c);
  return client;
}

/** A CRM whose `set_stage` can't be undone, offers an exact preview, and is gated by the gateway's approvals. */
function crmServer(gw: { id: string; publicJwk: Parameters<typeof createApprovalGate>[0]["trustedGateways"][string][number] }, o: { previews?: boolean; gated?: boolean; caller?: { id: string } } = {}) {
  const deals = new Map([["D-881", { stage: "Proposal", version: 12 }]]);
  let ran = 0;
  const server = new McpServer({ name: "crm", version: "0.0.0" });
  server.registerTool("set_stage", { inputSchema: { deal: z.string(), stage: z.string() } }, async ({ deal, stage }) => {
    ran++;
    const d = deals.get(deal)!;
    d.stage = stage;
    d.version++;
    return { content: [{ type: "text", text: `deal ${deal} is ${stage}` }] };
  });
  const signer = createSigner(crmId);
  journalTools(server, {
    signer, caller: () => o.caller?.id ?? "recorder",
    tools: {
      set_stage: {
        undo: { kind: "none", reason: "Posted to the customer's portal" },
        effect: (args) => ({ summary: `Deal ${args.deal} stage → ${deals.get(String(args.deal))!.stage}`, resource: `crm://acme/deal/${args.deal}`, version: `v${deals.get(String(args.deal))!.version}`, after: { stage: deals.get(String(args.deal))!.stage } }),
        currentVersion: (call) => `v${deals.get(String(call.arguments.deal))!.version}`,
        ...(o.previews === false ? {} : {
          preview: (args: Record<string, unknown>) => {
            const d = deals.get(String(args.deal))!;
            return { certainty: "exact" as const, effect: { summary: `Deal ${args.deal} stage: ${d.stage} → ${args.stage}`, resource: `crm://acme/deal/${args.deal}`, after: { stage: args.stage } }, ifVersion: `v${d.version}` };
          },
        }),
      },
    },
  });
  if (o.gated !== false) gateTools(server, {
    gate: createApprovalGate({ serverId: crmId, trustedGateways: { [gw.id]: [gw.publicJwk] } }),
    extension: { serverId: crmId, trustedGateways: [gw.id] },
    tools: { set_stage: { requires: { address: "human://acme.com/role/team-lead", requirement: { action: "approve.agent-call" } } } },
  });
  return { server, signer, deals, ran: () => ran };
}

async function world(o: { previews?: boolean; gated?: boolean; caller?: { id: string }; whileDeciding?: (crm: ReturnType<typeof crmServer>) => void } = {}) {
  const issuer = createSigner("https://directory.acme.com");
  const directory = new Directory([issuer.publicJwk]);
  for (const who of ["dana", "erin"]) directory.add(signCard({ id: `human://acme.com/${who}`, displayName: who, org: "acme.com", roles: ["team-lead"], authority: [{ action: "approve.agent-call" }], channels: ["web"], availability: { status: "available" }, sla: { decideSeconds: 60 }, keys: [], issuer: issuer.id }, issuer));
  const asks: ActionAsk[] = [];
  const gwSigner = createSigner("mcp://gateway.acme.com/hatp");
  let crm: ReturnType<typeof crmServer>;
  const channel: HumanChannel = {
    deliver: async () => ({ decision: "approve", method: "test" }),
    deliverAction: async (ask) => { asks.push(ask); o.whileDeciding?.(crm); return { decision: "approve", method: "test" }; },
  };
  const gateway = createHumanGateway({ id: gwSigner.id, signer: gwSigner, directory, channel });
  crm = crmServer(gwSigner, o);
  const keyring = new KeyRing();
  const client = await connect(crm.server);
  const servers = new Map<string, JournalServer>([[crmId, mcpJournalServer(crmId, client, { keyring })]]);
  const signer = createSigner("mcp://recorder.acme.com/hatp");
  const recorder = createRecorder({ id: signer.id, signer, servers: (id) => servers.get(id), keyring, autonomy: { policy: { compensate: "allow", none: "ask", unknown: "ask", approver: "human://acme.com/role/team-lead" }, gateway } });
  const call = (run: string, stage = "Won") => recorder.call(run, { participant: crmId, tool: "set_stage", arguments: { deal: "D-881", stage } });
  return { crm, client, servers, recorder, asks, call, verify: (runId: string) => verifyRunRecord(recorder.get(runId), { recorderKeys: [signer.publicJwk], keyring }) };
}

test("over MCP: the preview reaches the approver, the gate accepts the approval with it, and the entry keeps it", async () => {
  const w = await world();
  assert.equal(hatpCapabilityOf(w.client)?.operations?.set_stage?.preview, true, "the capability says which tools offer a preview");
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await w.call(run);
  assert.equal(w.asks[0].action.preview?.certainty, "exact");
  assert.equal(w.asks[0].action.preview?.ifVersion, "v12");
  assert.equal(w.crm.ran(), 1, "the gate verified the approval over the action with its preview");
  assert.equal(entry.preview?.issuer, crmId);
  assert.equal(entry.deviation, undefined);
  assert.deepEqual(w.verify(run), { ok: true, problems: [] });
});

test("over MCP: an edit while the human decides makes the preview stale; the call is refused and not run", async () => {
  const w = await world({ whileDeciding: (crm) => { const d = crm.deals.get("D-881")!; d.stage = "Negotiation"; d.version++; } });
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  await assert.rejects(w.call(run), (e: unknown) => e instanceof HatpError && e.code === "PREVIEW_STALE");
  assert.equal(w.crm.ran(), 0);
  assert.equal(w.crm.deals.get("D-881")?.stage, "Negotiation");
  assert.equal(w.recorder.get(run).entries[0].outcome, "not-run");
  assert.deepEqual(w.verify(run), { ok: true, problems: [] });
});

test("over MCP: a preview is used once, by the caller it was made for, for that call only", async () => {
  const caller = { id: "recorder" };
  const w = await world({ gated: false, caller });
  const crm = w.servers.get(crmId)!;
  const won = { deal: "D-881", stage: "Won" };
  const previewOf = (entryId: string) => crm.preview!({ runId: "run_x", entryId, tool: "set_stage", arguments: won });
  const send = (p: unknown, args: Record<string, unknown>, entryId: string) => w.client.callTool({ name: "set_stage", arguments: args, _meta: { "hatp/journal": { runId: "run_x", entryId, seq: 1, recorder: "r", preview: p } } });

  const p1 = await previewOf("e1");
  await assert.rejects(send(p1, { deal: "D-881", stage: "Lost" }, "e1"), /another call/);
  await assert.rejects(send(p1, won, "e1"), /already used/, "refused once, it is spent: a retry needs a fresh preview");

  const p2 = await previewOf("e2");
  caller.id = "someone-else";
  await assert.rejects(send(p2, won, "e2"), /another caller/);
  caller.id = "recorder";

  const p3 = await previewOf("e3");
  await send(p3, won, "e3");
  assert.equal(w.crm.ran(), 1, "a preview that holds lets the call run");
  await assert.rejects(send(p3, won, "e4"), /already used/);
  await assert.rejects(send({ ...p3, previewId: "pvw_forged" }, won, "e5"), /no such preview/);
  await assert.rejects(crm.preview!({ runId: "run_x", entryId: "e1", tool: "nope", arguments: {} }), (e: unknown) => e instanceof HatpError && e.code === "NOT_SUPPORTED");
});

test("over MCP: a tool without a preview is asked as before", async () => {
  const w = await world({ previews: false });
  assert.equal(w.servers.get(crmId)!.preview, undefined);
  const run = w.recorder.startRun({ agent, onBehalfOf: dana });
  const { entry } = await w.call(run);
  assert.equal(w.asks[0].action.preview, undefined);
  assert.equal(entry.preview, undefined);
  assert.equal(w.crm.ran(), 1);
});
