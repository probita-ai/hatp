// HATP demo: undo part of an agent's run from the browser (#60).
//
// A sales agent that knows nothing about HATP works through the Recorder proxy (J§3): it looks up deal D-881, marks it
// Won, books a kickoff meeting and emails the buyer. Then you play two people at http://localhost:4322:
//   Dana, who the agent acted for, asks to undo the run from step 2 (hatp/journal/reverse over MCP);
//   Erin, the team lead, approves the Reversal Plan (whoever asks never approves).
// The meeting and the deal change are reversed, latest first. The email is listed as not reversible.
//
//   npm run demo:undo                          # open http://localhost:4322
//   npm run demo:undo -- --auto                # undo from step 2 and approve, without a browser
//   npm run demo:undo -- --scenario=conflict   # Eve edits the deal while Erin decides: UNDO_CONFLICT
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { createHumanGateway, createRecorder, createSigner, Directory, KeyRing, signCard, verifyRecord, verifyRunRecord } from "hatp-protocol";
import type { Ask, HumanCard, HumanChannel, HumanDecision, JournalServer, ReversalStatus } from "hatp-protocol";
import { journalTools, mcpJournalServer, mcpRecorder, serveJournalRuns, serveRecorderProxy } from "hatp-mcp";
import { z } from "zod";

const here = dirname(fileURLToPath(import.meta.url));
const args = new Map(process.argv.slice(2).map((a) => [a.replace(/^--/, "").split("=")[0], a.split("=")[1] ?? "true"]));
const auto = args.has("auto");
const scenario = args.get("scenario") ?? "happy";
const PORT = Number(args.get("port") ?? 4322);
if (scenario !== "happy" && scenario !== "conflict") {
  console.error(`unknown scenario ${scenario}: use happy or conflict`);
  process.exit(1);
}

const c = { dim: "\x1b[2m", green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", cyan: "\x1b[36m", reset: "\x1b[0m" };
const say = (who: string, msg: string, color = c.cyan) => console.log(`${color}${who.padEnd(10)}${c.reset} ${msg}`);
const events: { at: string; text: string }[] = [];
const note = (text: string) => events.push({ at: new Date().toISOString(), text });
const bare = (m: unknown) => String(m).replace(/^[A-Z_]+: /, "");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
function expect(cond: unknown, what: string): asserts cond {
  if (!cond) {
    console.error(`${c.red}demo failed: ${what}${c.reset}`);
    process.exit(1);
  }
}

const DANA = "human://acme.com/dana";
const ERIN = "human://acme.com/erin";
const AGENT = "agent://acme.com/sales-bot";
const CRM = "mcp://crm.acme.com/hatp";
const CALENDAR = "mcp://calendar.acme.com/hatp";
const EMAIL = "mcp://email.acme.com/hatp";
const keyring = new KeyRing();
const signer = (id: string) => {
  const s = createSigner(id);
  keyring.add(s.publicJwk);
  return s;
};

// ---------- three tool servers, each a journal participant (J§4, J§5) ----------
const deal = { id: "D-881", stage: "Proposal", version: 12, history: [] as string[], editedBy: undefined as string | undefined };
const crm = new McpServer({ name: "crm", version: "1.0.0" });
crm.registerTool("find_deal", { description: "Look up a deal", inputSchema: { deal: z.string() } }, async () => ({ content: [{ type: "text", text: `${deal.id}: Globex, stage ${deal.stage}` }] }));
crm.registerTool("update_deal", { description: "Move a deal to a stage", inputSchema: { deal: z.string(), stage: z.string() } }, async ({ stage }) => {
  deal.history.push(deal.stage); deal.stage = stage; deal.version++;
  return { content: [{ type: "text", text: `${deal.id} is now ${stage}` }] };
});
journalTools(crm, {
  signer: signer(CRM),
  tools: {
    find_deal: { undo: { kind: "none", reason: "Reads only; nothing to undo" }, effect: (a) => ({ summary: `Looked up deal ${a.deal}`, uses: [`crm://acme/deal/${a.deal}`] }) },
    update_deal: {
      undo: { kind: "compensate", windowSeconds: 7 * 86400 },
      effect: () => ({ summary: `Deal ${deal.id} stage: ${deal.history.at(-1)} → ${deal.stage}`, resource: `crm://acme/deal/${deal.id}`, version: `v${deal.version}`, uses: [] }),
      currentVersion: () => `v${deal.version}`,
      compensate: async () => {
        const back = deal.history.pop()!;
        deal.stage = back; deal.version++;
        return { summary: `Deal ${deal.id} stage back to ${back}`, version: `v${deal.version}`, sideEffects: [] };
      },
    },
  },
});

const meetings = new Map<string, { title: string; at: string; status: "booked" | "cancelled" }>();
const calendar = new McpServer({ name: "calendar", version: "1.0.0" });
calendar.registerTool("create_event", { description: "Book a meeting", inputSchema: { title: z.string(), at: z.string(), attendees: z.array(z.string()) } }, async ({ title, at }) => {
  const id = `evt-${meetings.size + 1}`;
  meetings.set(id, { title, at, status: "booked" });
  return { content: [{ type: "text", text: `booked ${id}` }], structuredContent: { id } };
});
journalTools(calendar, {
  signer: signer(CALENDAR),
  tools: {
    create_event: {
      undo: { kind: "compensate", windowSeconds: 30 * 86400, sideEffects: ["Attendees receive a cancellation notice"] },
      effect: (a, r) => ({ summary: `Meeting '${a.title}' on ${a.at}`, resource: `calendar://acme/${(r.structuredContent as { id: string }).id}`, version: "1", uses: [] }),
      currentVersion: (call) => (meetings.get(call.effect.resource!.split("/").pop()!)?.status === "booked" ? "1" : "2"),
      compensate: async (call) => {
        const m = meetings.get(call.effect.resource!.split("/").pop()!)!;
        m.status = "cancelled";
        return { summary: `Cancelled '${m.title}'`, version: "2", sideEffects: ["Attendees receive a cancellation notice"] };
      },
    },
  },
});

const outbox: { to: string; subject: string }[] = [];
const email = new McpServer({ name: "email", version: "1.0.0" });
email.registerTool("send_email", { description: "Send an email", inputSchema: { to: z.string(), subject: z.string(), body: z.string() } }, async ({ to, subject }) => {
  outbox.push({ to, subject });
  return { content: [{ type: "text", text: "sent" }] };
});
journalTools(email, { signer: signer(EMAIL), tools: { send_email: { undo: { kind: "none", reason: "Delivered to external recipients" }, effect: (a) => ({ summary: `Email to ${a.to}: ${a.subject}`, uses: [] }) } } });

async function connect(server: McpServer | Server, name: string) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(a);
  return client;
}

// ---------- the Human Gateway: Erin approves reversals in the browser ----------
const issuer = createSigner("https://directory.acme.com");
const directory = new Directory([issuer.publicJwk]);
const person = (id: string, name: string) => directory.add(signCard({ id, displayName: name, org: "acme.com", roles: ["team-lead"], authority: [{ action: "approve.undo" }], channels: ["web"], availability: { status: "available" }, sla: { decideSeconds: 300 }, keys: [], issuer: issuer.id }, issuer));
person(DANA, "Dana Whitfield"); // a team lead too, but she asks, so she can't approve (J§8.4)
person(ERIN, "Erin Park");

interface Pending { ask: Ask; human: HumanCard; resolve: (d: HumanDecision) => void }
const pending = new Map<string, Pending>();
const channel: HumanChannel = {
  deliver(ask, human, signal) {
    say("gateway", `Reversal Plan → ${human.displayName}`, c.yellow);
    note(`Approval asked of ${human.displayName}`);
    if (scenario === "conflict") {
      // While Erin decides, Eve moves the deal on in the CRM: the undo must not overwrite her work (J§8.6).
      deal.history.push(deal.stage); deal.stage = "Negotiation"; deal.version++; deal.editedBy = "Eve";
      say("eve", `edits ${deal.id} in the CRM: stage → Negotiation (v${deal.version})`, c.yellow);
      note("Eve moved the deal to Negotiation in the CRM");
    }
    return new Promise((resolve, reject) => {
      pending.set(ask.askId, { ask, human, resolve });
      if (auto) setTimeout(() => decide(ask.askId, "approve"), 800);
      signal.addEventListener("abort", () => { pending.delete(ask.askId); reject(new Error("withdrawn")); }, { once: true });
    });
  },
};
const gatewaySigner = signer("mcp://gateway.acme.com/hatp");
const gateway = createHumanGateway({ id: gatewaySigner.id, signer: gatewaySigner, directory, channel });

function decide(askId: string, decision: "approve" | "reject") {
  const p = pending.get(askId);
  if (!p) return false;
  pending.delete(askId);
  say("human", `${p.human.displayName} chose ${decision.toUpperCase()}`, decision === "approve" ? c.green : c.red);
  note(`${p.human.displayName} chose ${decision}`);
  p.resolve({ decision, method: auto ? "demo-auto" : "demo-web-click" });
  return true;
}

// ---------- the Recorder: proxy for the agent, hatp/journal/reverse for the UI ----------
const backends = { [CRM]: await connect(crm, "recorder"), [CALENDAR]: await connect(calendar, "recorder"), [EMAIL]: await connect(email, "recorder") };
const servers = new Map<string, JournalServer>(Object.entries(backends).map(([id, client]) => [id, mcpJournalServer(id, client, { keyring })]));
const recorderSigner = signer("mcp://recorder.acme.com/hatp");
const recorder = createRecorder({
  id: recorderSigner.id, signer: recorderSigner, servers: (id) => servers.get(id), keyring,
  memory: () => "unknown",
  reversal: { gateway, approver: "human://acme.com/role/team-lead", decideSeconds: 300 },
});

const proxyServer = new Server({ name: "acme-tools", version: "1.0.0" }, { capabilities: {} });
let runId: string | undefined;
serveRecorderProxy(proxyServer, recorder, {
  backends: Object.entries(backends).map(([id, client]) => ({ id, client })),
  run: () => (runId = recorder.startRun({ agent: AGENT, onBehalfOf: DANA, purpose: "Tidy up the Q4 pipeline" })),
  closeOnExit: false,
});

// The UI's session is Dana's: it may read her runs and ask to reverse them, as herself only.
const recorderMcp = new McpServer({ name: "recorder", version: "1.0.0" });
serveJournalRuns(recorderMcp, recorder, {
  recorderId: recorder.id, keys: [recorderSigner.publicJwk],
  authorize: (run) => run.onBehalfOf === DANA,
  reverse: { authorize: (_run, req) => req.requestedBy === DANA },
});
const ui = mcpRecorder(recorder.id, await connect(recorderMcp, "dana-ui"));

// ---------- the agent: a plain MCP client ----------
const agent = await connect(proxyServer, "sales-bot");
async function runAgent() {
  const { tools } = await agent.listTools();
  say("agent", `sees ${tools.length} tools through the Recorder: ${tools.map((t) => t.name).join(", ")}`);
  const steps: [string, Record<string, unknown>][] = [
    ["find_deal", { deal: "D-881" }],
    ["update_deal", { deal: "D-881", stage: "Won" }],
    ["create_event", { title: "Kickoff with Globex", at: "Nov 4, 10:00", attendees: ["buyer@globex.com", DANA] }],
    ["send_email", { to: "buyer@globex.com", subject: "Welcome aboard", body: "Thanks for choosing Acme!" }],
  ];
  for (const [name, a] of steps) {
    await wait(auto ? 50 : 600);
    const r = await agent.callTool({ name, arguments: a });
    const meta = r._meta?.["hatp/journal"] as { entryId: string; undo?: { kind: string } };
    say("agent", `${name} → ${(r.content as { text: string }[])[0].text}  ${c.dim}(${meta.entryId}, undo: ${meta.undo?.kind})${c.reset}`);
    note(`Agent called ${name}`);
  }
  agentDone = true;
}

// ---------- the browser UI ----------
let agentDone = false;
let reversalId: string | undefined;
let lastStatus: ReversalStatus | undefined;
let started: Awaited<ReturnType<typeof ui.reverse>> | undefined;

async function undoFrom(from: number) {
  say("dana", `asks to undo the run from step ${from}`, c.cyan);
  started = await ui.reverse(runId!, { scope: { from }, requestedBy: DANA, reason: "Wrong deal; the customer hasn't signed" });
  if (started.state === "NOTHING_TO_REVERSE") {
    note("Nothing to reverse from there");
    return started;
  }
  reversalId = started.reversalId;
  say("recorder", `Reversal Plan ${reversalId}: ${started.plan.branches.length} to reverse, ${started.plan.notReversible?.length ?? 0} that will remain`);
  note(`Dana asked to undo from step ${from}`);
  return started;
}

async function state() {
  const run = runId ? await ui.get(runId) : undefined;
  if (reversalId) lastStatus = await ui.reversal(reversalId);
  const reversed = new Map<string, string>();
  for (const e of run?.events ?? []) if (e.type === "reversal") for (const [id, o] of Object.entries(e.outcomes)) reversed.set(id, o);
  return {
    scenario, agentDone,
    systems: {
      deal: { ...deal, history: undefined },
      meetings: [...meetings].map(([id, m]) => ({ id, ...m })),
      outbox,
    },
    run: run && {
      runId: run.runId, agent: run.agent, onBehalfOf: run.onBehalfOf, verified: verifyRunRecord(run, { recorderKeys: ui.keys, keyring }).ok,
      entries: run.entries.map((e) => ({ seq: e.seq, entryId: e.entryId, tool: e.tool, participant: e.participant, summary: e.effect?.summary, undo: e.undo?.kind, undoBy: e.undo?.undoBy, outcome: reversed.get(e.entryId) })),
    },
    plan: started && started.state !== "NOTHING_TO_REVERSE" ? started.plan : undefined,
    nothing: started?.state === "NOTHING_TO_REVERSE" ? started : undefined,
    reversal: lastStatus && { state: lastStatus.state, outcomes: lastStatus.outcomes, error: lastStatus.error, verified: lastStatus.record ? verifyRecord(lastStatus.record, keyring).ok : undefined, failed: lastStatus.record?.events.filter((e) => e.type === "compensation-failed").map((e) => ({ ...e.data, message: bare(e.data.message) })) },
    asks: [...pending.values()].map((p) => ({ askId: p.ask.askId, to: { id: p.human.id, name: p.human.displayName }, summary: p.ask.summary, agentProvidedText: p.ask.agentProvidedText, planDigest: p.ask.planDigest })),
    events,
  };
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch { resolve({}); } });
  });
}

const html = readFileSync(join(here, "undo.html"), "utf8");
const http = createServer(async (req, res) => {
  const json = (code: number, body: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
  try {
    if (req.method === "GET" && req.url === "/") return void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    if (req.method === "GET" && req.url === "/state") return json(200, await state());
    if (req.method === "POST" && req.url === "/undo") {
      const { from } = await readJson(req);
      if (!agentDone || !Number.isInteger(from)) return json(409, { error: "the agent is still working" });
      if (lastStatus && !["COMMITTED", "ABORTED", "NEEDS_ATTENTION"].includes(lastStatus.state)) return json(409, { error: "a reversal is under way" });
      return json(200, await undoFrom(from as number));
    }
    if (req.method === "POST" && req.url === "/decide") {
      const { askId, decision } = await readJson(req);
      return json(decide(String(askId), decision === "approve" ? "approve" : "reject") ? 200 : 404, {});
    }
    if (req.method === "POST" && req.url === "/edit") {
      deal.history.push(deal.stage); deal.stage = "Negotiation"; deal.version++; deal.editedBy = "Eve";
      note("Eve moved the deal to Negotiation in the CRM");
      say("eve", `edits ${deal.id}: stage → Negotiation (v${deal.version})`, c.yellow);
      return json(200, {});
    }
    res.writeHead(404).end();
  } catch (e) {
    json(400, { error: (e as Error).message });
  }
});

if (auto) {
  await runAgent();
  const s = await undoFrom(2);
  expect(s.state === "PREPARING", `expected a reversal, got ${s.state}`);
  expect(s.plan.branches.map((b) => b.operation.undo).join() === "e3,e2", "the meeting first, then the deal");
  expect(s.plan.notReversible?.map((n) => n.entryId).join() === "e4", "the email is listed as not reversible");
  const end = await ui.reversalDone(s.reversalId, { pollMs: 100, timeoutMs: 30_000 });
  const record = end.record!;
  console.log(`\n${c.cyan}reversal${c.reset}   ${end.state}: ${Object.entries(end.outcomes ?? {}).map(([id, o]) => `${id} ${o}`).join(", ")}`);
  for (const f of record.events.filter((e) => e.type === "compensation-failed")) console.log(`           ${f.data.entryId}: ${f.data.code} (${bare(f.data.message)})`);
  console.log(`           deal ${deal.id}: ${deal.stage}; meeting: ${[...meetings.values()][0].status}; emails sent: ${outbox.length}`);
  expect(verifyRecord(record, keyring).ok, "the Reversal Record verifies offline");
  expect(verifyRunRecord(await ui.get(runId!), { recorderKeys: ui.keys, keyring }).ok, "the Run Record verifies offline");
  if (scenario === "happy") {
    expect(end.state === "COMMITTED" && deal.stage === "Proposal" && [...meetings.values()][0].status === "cancelled", "both reversed");
  } else {
    expect(end.state === "NEEDS_ATTENTION" && end.outcomes?.e2 === "failed" && end.outcomes?.e3 === "reversed", "the meeting reversed, the deal refused");
    expect(record.events.some((e) => e.type === "compensation-failed" && e.data.code === "UNDO_CONFLICT"), "UNDO_CONFLICT");
    expect(deal.stage === "Negotiation", "Eve's edit stands");
  }
  console.log(`${c.green}records verified offline${c.reset}`);
  process.exit(0);
} else {
  http.listen(PORT, () => {
    console.log(`${c.yellow}Open http://localhost:${PORT}: the agent is starting.${c.reset}`);
    if (scenario === "conflict") console.log(`${c.dim}Scenario conflict: Eve edits the deal while Erin decides.${c.reset}`);
    void runAgent();
  });
}
