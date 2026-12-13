// The conformance checks (spec/conformance.md, #64) over MCP: the reference journal binding passes J1–J7, and a
// passing run is what lets a Recorder with requireExercisedUndo forward that operation without asking.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { checkJournalServer, createRecorder, createSigner, JOURNAL_CASES, KeyRing } from "hatp-protocol";
import type { AskApproveRequest } from "hatp-protocol";
import { z } from "zod";
import { journalTools, mcpJournalServer } from "../src/index.ts";

const id = "mcp://pay.acme.com/hatp";

async function payments() {
  const world = { charged: 0, refunded: 0, held: 0, version: 1 };
  const s = new McpServer({ name: "pay", version: "0" });
  s.registerTool("charge", { inputSchema: { amount: z.number() } }, async () => { world.charged++; world.version++; return { content: [{ type: "text", text: "charged" }] }; });
  s.registerTool("hold", { inputSchema: { amount: z.number() } }, async () => { world.held++; return { content: [{ type: "text", text: "held" }] }; });
  journalTools(s, {
    signer: createSigner(id),
    tools: {
      charge: {
        undo: { kind: "compensate", windowSeconds: 3600 },
        effect: () => ({ summary: "charged", resource: "pay://charges/1", version: `v${world.version}`, uses: [] }),
        currentVersion: () => `v${world.version}`,
        compensate: async () => { world.refunded++; world.version++; return { summary: "refunded", version: `v${world.version}` }; },
      },
      hold: {
        undo: { kind: "compensate", windowSeconds: 3600 },
        effect: () => ({ summary: "held", resource: "pay://holds/1", version: "h1", uses: [] }),
        currentVersion: () => "h1",
        compensate: async () => ({ summary: "released", version: "h2" }),
      },
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await s.connect(b);
  const client = new Client({ name: "conformance", version: "0" });
  await client.connect(a);
  const keyring = new KeyRing();
  return { world, keyring, server: mcpJournalServer(id, client, { keyring }) };
}

test("the reference journal binding passes J1–J7 over MCP", async () => {
  const p = await payments();
  const report = await checkJournalServer(p.server, { tool: "charge", arguments: { amount: 10 }, otherArguments: { amount: 99 }, keyring: p.keyring, observe: () => ({ ...p.world }) });
  assert.deepEqual(report.cases.map((c) => [c.id, c.result, c.problem]), JOURNAL_CASES.map(([caseId]) => [caseId, "passed", undefined]));
  assert.deepEqual(report.exercised, [`${id}#charge`]);
  assert.deepEqual({ charged: p.world.charged, refunded: p.world.refunded }, { charged: 1, refunded: 1 }, "one call, one undo, however often they were asked for");
});

test("a conformance run's exercised undo feeds the autonomy policy: that operation goes ahead, the others ask", async () => {
  const p = await payments();
  const report = await checkJournalServer(p.server, { tool: "charge", arguments: { amount: 10 }, otherArguments: { amount: 99 }, keyring: p.keyring, observe: () => ({ ...p.world }) });
  const asked: AskApproveRequest[] = [];
  const signer = createSigner("mcp://recorder.acme.com/hatp");
  const recorder = createRecorder({
    id: signer.id, signer, keyring: p.keyring, servers: (x) => (x === id ? p.server : undefined),
    autonomy: {
      policy: { compensate: "allow", requireExercisedUndo: true, exercisedUndo: report.exercised, approver: "human://acme.com/role/finance-approver" },
      gateway: { askApprove: async (req) => { asked.push(req); return { decision: "reject", approvals: [] }; } },
    },
  });
  const run = recorder.startRun({ agent: "agent://acme.com/bot", onBehalfOf: "human://acme.com/dana" });
  await recorder.call(run, { participant: id, tool: "charge", arguments: { amount: 5 } });
  assert.equal(asked.length, 0, "charge's undo passed J6 and J7: allowed");
  await assert.rejects(recorder.call(run, { participant: id, tool: "hold", arguments: { amount: 5 } }));
  assert.equal(asked.length, 1, "hold's undo was never shown to work: asked, and here rejected");
  assert.equal(p.world.held, 0);
});
