// The Recorder over MCP, both sides (#121, #122): an unmodified agent calls its tools through the Recorder proxy, and
// a human's UI asks for a reversal with hatp/journal/reverse and follows it through hatp/txn/status.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { createHumanGateway, createRecorder, createSigner, Directory, HatpError, KeyRing, signCard, verifyRecord, verifyRunRecord } from "hatp-protocol";
import type { HumanChannel, JournalServer, Participant, RecorderOptions } from "hatp-protocol";
import { z } from "zod";
import { journalTools, mcpJournalServer, mcpRecorder, serveHatp, serveJournalRuns, serveRecorderProxy } from "../src/index.ts";
import type { RecorderProxyOptions } from "../src/index.ts";

const dana = "human://acme.com/dana";
const erin = "human://acme.com/erin";
const agent = "agent://acme.com/sales-bot";
const CRM = "mcp://crm.acme.com/hatp";
const EMAIL = "mcp://email.acme.com/hatp";
const NOTES = "mcp://notes.example";
const isCode = (code: string) => (e: unknown) => e instanceof HatpError && e.code === code;
const hatpCodeOf = (e: unknown) => ((e as { data?: { hatpCode?: string } }).data?.hatpCode);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function connect(server: McpServer | Server, name = "client") {
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name, version: "0.0.0" });
  await client.connect(c);
  return client;
}

function crmServer() {
  const deals = new Map<string, { stage: string; version: number; history: string[] }>([["D-881", { stage: "Proposal", version: 12, history: [] }]]);
  const server = new McpServer({ name: "crm", version: "0.0.0" });
  server.registerTool("update_deal", { description: "Move a deal to a stage", inputSchema: { deal: z.string(), stage: z.string() } }, async ({ deal, stage }) => {
    const d = deals.get(deal)!;
    if (stage === "Bogus") return { content: [{ type: "text", text: "no such stage" }], isError: true };
    d.history.push(d.stage); d.stage = stage; d.version++;
    return { content: [{ type: "text", text: `deal ${deal} is ${stage}` }] };
  });
  server.registerTool("ping", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: "crm pong" }] }));
  const signer = createSigner(CRM);
  journalTools(server, {
    signer,
    tools: {
      update_deal: {
        undo: { kind: "compensate", windowSeconds: 3600 },
        effect: (args) => {
          const d = deals.get(String(args.deal))!;
          return { summary: `Deal ${args.deal} stage: ${d.history.at(-1)} → ${d.stage}`, resource: `crm://acme/deal/${args.deal}`, version: `v${d.version}`, uses: [] };
        },
        currentVersion: (call) => `v${deals.get(String(call.arguments.deal))!.version}`,
        compensate: async (call) => {
          const d = deals.get(String(call.arguments.deal))!;
          d.stage = d.history.pop()!; d.version++;
          return { summary: `Deal ${call.arguments.deal} stage back to ${d.stage}`, version: `v${d.version}`, sideEffects: [] };
        },
      },
      ping: { undo: { kind: "none", reason: "reads only" }, effect: () => ({ summary: "ping", uses: [] }) },
    },
  });
  return { server, signer, deals, edit: (deal: string, stage: string) => { const d = deals.get(deal)!; d.history.push(d.stage); d.stage = stage; d.version++; } };
}

function emailServer() {
  const server = new McpServer({ name: "email", version: "0.0.0" });
  const sent: unknown[] = [];
  server.registerTool("send_email", { inputSchema: { to: z.string() } }, async (args) => { sent.push(args); return { content: [{ type: "text", text: "sent" }] }; });
  const signer = createSigner(EMAIL);
  journalTools(server, { signer, tools: { send_email: { undo: { kind: "none", reason: "Delivered to external recipients" }, effect: (a) => ({ summary: `Email to ${a.to}`, uses: [] }) } } });
  return { server, signer, sent };
}

/** A plain MCP server, with no journal: its calls are recorded as unknown. `ping` clashes with the CRM's. */
function notesServer(o: { slowMs?: number } = {}) {
  const server = new McpServer({ name: "notes", version: "0.0.0" });
  server.registerTool("append_note", { inputSchema: { text: z.string() } }, async () => {
    if (o.slowMs) await wait(o.slowMs);
    return { content: [{ type: "text", text: "ok" }] };
  });
  server.registerTool("ping", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: "notes pong" }] }));
  return { server };
}

async function world(o: { decide?: () => "approve" | "reject"; decideAfterMs?: number; autonomy?: RecorderOptions["autonomy"]; notesSlowMs?: number } = {}) {
  const crm = crmServer();
  const email = emailServer();
  const notes = notesServer({ slowMs: o.notesSlowMs });
  const keyring = new KeyRing();
  const clients = { crm: await connect(crm.server), email: await connect(email.server), notes: await connect(notes.server) };
  const servers = new Map<string, JournalServer>([
    [CRM, mcpJournalServer(CRM, clients.crm, { keyring })],
    [EMAIL, mcpJournalServer(EMAIL, clients.email, { keyring })],
    [NOTES, mcpJournalServer(NOTES, clients.notes, { keyring, requestTimeoutMs: o.notesSlowMs ? 50 : undefined })],
  ]);
  const issuer = createSigner("https://directory.acme.com");
  const directory = new Directory([issuer.publicJwk]);
  for (const who of ["dana", "erin"]) directory.add(signCard({ id: `human://acme.com/${who}`, displayName: who, org: "acme.com", roles: ["team-lead"], authority: [{ action: "approve.undo" }], channels: ["web"], availability: { status: "available" }, sla: { decideSeconds: 60 }, keys: [], issuer: issuer.id }, issuer));
  const channel: HumanChannel = { deliver: (_a, _h, signal) => new Promise((resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("withdrawn"))); setTimeout(() => resolve({ decision: o.decide?.() ?? "approve", method: "test" }), o.decideAfterMs ?? 2); }) };
  const gwSigner = createSigner("mcp://gateway.acme.com/hatp");
  const gateway = createHumanGateway({ id: gwSigner.id, signer: gwSigner, directory, channel });
  keyring.add(gwSigner.publicJwk);
  const signer = createSigner("mcp://recorder.acme.com/hatp");
  keyring.add(signer.publicJwk);
  const recorder = createRecorder({ id: signer.id, signer, servers: (id) => servers.get(id), keyring, autonomy: o.autonomy, reversal: { gateway, approver: "human://acme.com/role/team-lead", decideSeconds: 60 }, inDoubt: { retries: 1, retryMs: 1 } });
  return { crm, email, notes, clients, keyring, recorder, signer };
}
type W = Awaited<ReturnType<typeof world>>;

/** An agent that knows nothing of HATP, connected to the Recorder proxy. */
async function agentOf(w: W, o: Partial<RecorderProxyOptions> = {}) {
  const proxyServer = new Server({ name: "recorder-proxy", version: "0.0.0" }, { capabilities: {} });
  let started = 0;
  const proxy = serveRecorderProxy(proxyServer, w.recorder, {
    backends: [{ id: CRM, client: w.clients.crm }, { id: EMAIL, client: w.clients.email }, { id: NOTES, client: w.clients.notes, prefix: "notes_" }],
    run: () => { started++; return w.recorder.startRun({ agent, onBehalfOf: dana, purpose: "Tidy up the Q4 pipeline" }); },
    ...o,
  });
  const client = await connect(proxyServer, "agent");
  return { client, proxy, started: () => started };
}

// ---------------------------------------------------------------------------------------------
// #122: the Recorder as an MCP proxy

test("an unmodified agent's calls go through the proxy: journaled, with the tool's own result and no compensation token", async () => {
  const w = await world();
  const a = await agentOf(w);
  const { tools } = await a.client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["notes_append_note", "notes_ping", "ping", "send_email", "update_deal"]);
  assert.equal(tools.find((t) => t.name === "update_deal")?.description, "Move a deal to a stage", "the backend's own tool description");
  assert.deepEqual(Object.keys((tools.find((t) => t.name === "update_deal")?.inputSchema as { properties: object }).properties), ["deal", "stage"]);

  const r1 = await a.client.callTool({ name: "update_deal", arguments: { deal: "D-881", stage: "Won" } });
  const r2 = await a.client.callTool({ name: "send_email", arguments: { to: "buyer@globex.com" } });
  const r3 = await a.client.callTool({ name: "notes_append_note", arguments: { text: "closed" } });
  const r4 = await a.client.callTool({ name: "notes_ping", arguments: {} });
  assert.deepEqual(r1.content, [{ type: "text", text: "deal D-881 is Won" }]);
  assert.deepEqual(r4.content, [{ type: "text", text: "notes pong" }], "the prefix routes to the right backend");
  const meta = r1._meta?.["hatp/journal"] as Record<string, unknown>;
  assert.equal(meta.runId, a.proxy.runId());
  assert.equal(meta.entryId, "e1");
  assert.equal((meta.undo as { kind: string }).kind, "compensate");
  assert.ok(!JSON.stringify(r1).includes("ctk_") && !JSON.stringify(r1).includes("compensationToken"), "the agent never sees a compensation token");
  assert.deepEqual((r2._meta?.["hatp/journal"] as { undo: unknown }).undo, { kind: "none" });
  assert.deepEqual((r3._meta?.["hatp/journal"] as { undo: unknown }).undo, { kind: "unknown" });
  assert.equal(a.started(), 1, "one run per session");

  const run = w.recorder.get(a.proxy.runId()!);
  assert.deepEqual(run.entries.map((e) => [e.participant, e.tool, e.undo?.kind]), [[CRM, "update_deal", "compensate"], [EMAIL, "send_email", "none"], [NOTES, "append_note", "unknown"], [NOTES, "ping", "unknown"]]);
  assert.deepEqual(verifyRunRecord(run, { recorderKeys: [w.signer.publicJwk], keyring: w.keyring }), { ok: true, problems: [] });

  await a.client.close();
  for (let i = 0; i < 50 && !w.recorder.get(run.runId).closedAt; i++) await wait(10);
  assert.ok(w.recorder.get(run.runId).closedAt, "the run is closed when the agent's session ends");
});

test("concurrent first calls start one run; a tool's own error result passes through, journaled", async () => {
  const w = await world();
  const a = await agentOf(w);
  const [x, y] = await Promise.all([
    a.client.callTool({ name: "update_deal", arguments: { deal: "D-881", stage: "Bogus" } }),
    a.client.callTool({ name: "ping", arguments: {} }),
  ]);
  assert.equal(a.started(), 1);
  assert.equal(x.isError, true);
  assert.deepEqual(x.content, [{ type: "text", text: "no such stage" }]);
  assert.deepEqual(y.content, [{ type: "text", text: "crm pong" }]);
  assert.equal(w.recorder.get(a.proxy.runId()!).entries.length, 2);
});

test("clashing tool names are refused until one backend gets a prefix; an unknown tool is an error", async () => {
  const w = await world();
  const a = await agentOf(w, { backends: [{ id: CRM, client: w.clients.crm }, { id: NOTES, client: w.clients.notes }] });
  await assert.rejects(a.client.listTools(), /ping is offered by both mcp:\/\/crm\.acme\.com\/hatp and mcp:\/\/notes\.example/);
  const b = await agentOf(w);
  await assert.rejects(b.client.callTool({ name: "drop_tables", arguments: {} }), /Tool drop_tables not found/);
  assert.equal(b.started(), 0, "an unknown tool starts no run");
});

test("the Recorder's refusals reach the agent as HATP errors naming the entry; a call with no answer is OUTCOME_UNKNOWN", async () => {
  const w = await world({ autonomy: { policy: { unknown: "block", none: "block", compensateViaUi: "block" } }, notesSlowMs: 300 });
  const a = await agentOf(w);
  const blocked = await a.client.callTool({ name: "send_email", arguments: { to: "buyer@globex.com" } }).then(() => undefined, (e) => e);
  assert.equal(hatpCodeOf(blocked), "UNDO_POLICY_BLOCKED");
  assert.equal((blocked as { data: { entryId: string } }).data.entryId, "e1");
  assert.deepEqual(w.email.sent, [], "a blocked call never reaches the server");
  const ok = await a.client.callTool({ name: "update_deal", arguments: { deal: "D-881", stage: "Won" } });
  assert.equal(ok.isError, undefined);

  const w2 = await world({ notesSlowMs: 300 });
  const b = await agentOf(w2);
  const lost = await b.client.callTool({ name: "notes_append_note", arguments: { text: "x" } }).then(() => undefined, (e) => e);
  assert.equal(hatpCodeOf(lost), "OUTCOME_UNKNOWN", "never 'not performed': the call may have run");
  assert.equal(w2.recorder.get(b.proxy.runId()!).entries[0].outcome, "in-doubt");
});

// ---------------------------------------------------------------------------------------------
// #121: hatp/journal/reverse, with progress through hatp/txn/status

async function served(w: W, o: { read?: () => boolean; reverse?: (req: { requestedBy?: string }) => boolean; before?: Participant } = {}) {
  const server = new McpServer({ name: "recorder", version: "0.0.0" });
  if (o.before) serveHatp(server, o.before, { version: "0.1", roles: ["human-gateway"], keys: [] });
  serveJournalRuns(server, w.recorder, {
    recorderId: w.recorder.id, keys: [w.signer.publicJwk], authorize: () => o.read?.() ?? true,
    reverse: { authorize: (_run, req) => o.reverse?.(req) ?? req.requestedBy === dana },
  });
  return mcpRecorder(w.recorder.id, await connect(server, "ui"));
}

test("hatp/journal/reverse answers with the plan at once; status follows it to a verified Reversal Record", async () => {
  const w = await world({ decideAfterMs: 150 });
  const a = await agentOf(w);
  await a.client.callTool({ name: "ping", arguments: {} });
  await a.client.callTool({ name: "update_deal", arguments: { deal: "D-881", stage: "Won" } });
  await a.client.callTool({ name: "send_email", arguments: { to: "buyer@globex.com" } });
  const runId = a.proxy.runId()!;
  const ui = await served(w);

  const started = await ui.reverse(runId, { scope: { from: 2 }, requestedBy: dana, reason: "Wrong deal" });
  if (started.state !== "PREPARING") assert.fail(`got ${started.state}`);
  assert.deepEqual(started.plan.branches.map((b) => b.operation), [{ undo: "e2", ifVersion: "v13" }]);
  assert.deepEqual(started.plan.notReversible, [{ entryId: "e3", reason: "Delivered to external recipients", summary: "Email to buyer@globex.com" }]);
  assert.equal((await ui.reversal(started.reversalId)).state, "PREPARING");

  const end = await ui.reversalDone(started.reversalId, { pollMs: 20 });
  assert.equal(end.state, "COMMITTED");
  assert.deepEqual(end.outcomes, { e2: "reversed" });
  assert.equal(w.crm.deals.get("D-881")?.stage, "Proposal");
  assert.deepEqual(verifyRecord(end.record!, w.keyring), { ok: true, problems: [] });
  const run = await ui.get(runId);
  assert.deepEqual(run.events.map((e) => e.type), ["reversal"]);
});

test("someone else's edit in between: the reversal ends NEEDS_ATTENTION with UNDO_CONFLICT, and nothing is overwritten", async () => {
  const w = await world({ decideAfterMs: 100 });
  const a = await agentOf(w);
  await a.client.callTool({ name: "update_deal", arguments: { deal: "D-881", stage: "Won" } });
  const ui = await served(w);
  const started = await ui.reverse(a.proxy.runId()!, { scope: { from: 1 }, requestedBy: dana });
  if (started.state !== "PREPARING") assert.fail();
  w.crm.edit("D-881", "Negotiation"); // eve edits the deal while the approver decides
  const end = await ui.reversalDone(started.reversalId, { pollMs: 20 });
  assert.equal(end.state, "NEEDS_ATTENTION");
  assert.deepEqual(end.outcomes, { e1: "failed" });
  assert.equal(end.record!.events.find((e) => e.type === "compensation-failed")?.data.code, "UNDO_CONFLICT");
  assert.equal(w.crm.deals.get("D-881")?.stage, "Negotiation", "eve's change stands");
});

test("only who may see the run may ask, as themselves; unknown reversals and bad requests are refused", async () => {
  const w = await world();
  const a = await agentOf(w);
  await a.client.callTool({ name: "update_deal", arguments: { deal: "D-881", stage: "Won" } });
  const runId = a.proxy.runId()!;
  let read = true;
  const ui = await served(w, { read: () => read });

  await assert.rejects(ui.reverse(runId, { scope: { from: 1 }, requestedBy: erin }), isCode("AUTHORITY_INSUFFICIENT"), "dana's session can't ask as erin");
  await assert.rejects(ui.reverse(runId, { scope: { from: 1 } } as never), isCode("AUTHORITY_INSUFFICIENT"));
  await assert.rejects(ui.reverse(runId, { scope: { from: "1" }, requestedBy: dana } as never), isCode("PLAN_INVALID"));
  await assert.rejects(ui.reverse("run_nope", { scope: { from: 1 }, requestedBy: dana }), isCode("RUN_UNKNOWN"));
  await assert.rejects(ui.reversal("rev_nope"), isCode("TXN_UNKNOWN"));
  const nothing = await ui.reverse(runId, { scope: { entries: ["e1"] }, requestedBy: dana, force: [] });
  assert.equal(nothing.state, "PREPARING");
  const id = (nothing as { reversalId: string }).reversalId;

  read = false;
  await assert.rejects(ui.reverse(runId, { scope: { from: 1 }, requestedBy: dana }), isCode("RUN_UNKNOWN"), "a run you can't see doesn't exist");
  await assert.rejects(ui.reversal(id), isCode("TXN_UNKNOWN"), "nor do its reversals");
  read = true;
  assert.equal((await ui.reversalDone(id, { pollMs: 10 })).state, "COMMITTED");
  const again = await ui.reverse(runId, { scope: { entries: ["e1"] }, requestedBy: dana });
  assert.equal(again.state, "NOTHING_TO_REVERSE");
});

test("hatp/txn/status for anything but a reversal goes to the handler that was there; without reverse, it isn't served", async () => {
  const w = await world();
  const gatewayLike = { id: "mcp://gateway.acme.com/hatp", prepare: async () => ({ vote: "yes" }), status: async (req: { txnId: string }) => ({ vote: "yes", txnId: req.txnId, from: "gateway" }) } as unknown as Participant;
  const server = new McpServer({ name: "both", version: "0.0.0" });
  serveHatp(server, gatewayLike, { version: "0.1", roles: ["human-gateway"], keys: [] });
  serveJournalRuns(server, w.recorder, { recorderId: w.recorder.id, keys: [w.signer.publicJwk], authorize: () => true, reverse: { authorize: () => true } });
  const client = await connect(server);
  const r = await client.request({ method: "hatp/txn/status", params: { txnId: "txn_other", branchId: "b" } }, z.record(z.string(), z.unknown()));
  assert.equal(r.from, "gateway");

  const plain = new McpServer({ name: "read-only", version: "0.0.0" });
  serveJournalRuns(plain, w.recorder, { recorderId: w.recorder.id, keys: [w.signer.publicJwk], authorize: () => true });
  const ro = mcpRecorder(w.recorder.id, await connect(plain));
  await assert.rejects(ro.reverse("run_x", { scope: { from: 1 }, requestedBy: dana }), isCode("NOT_SUPPORTED"));
  assert.throws(() => serveJournalRuns(new McpServer({ name: "x", version: "0" }), { get: w.recorder.get }, { recorderId: w.recorder.id, keys: [w.signer.publicJwk], authorize: () => true, reverse: { authorize: () => true } }), /needs a Recorder with startReversal/);
});
